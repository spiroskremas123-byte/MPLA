import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, sendPasswordResetEmail, signOut }
  from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { getFirestore, collection, doc, getDoc, addDoc, updateDoc, deleteDoc, onSnapshot, query, where,
  serverTimestamp, arrayUnion, arrayRemove }
  from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

// Must match the list in firestore.rules
const STATES = {
  planning: ["Planning", "#8a8f98"],
  progress: ["In progress", "#2f7de1"],
  review:   ["In review", "#e3a008"],
  blocked:  ["Blocked", "#e0453a"],
  done:     ["Done", "#2ea44f"]
};

const $ = (id) => document.getElementById(id);
const cards = new Map();   // projectId -> card
let me = null;             // { uid, name, role }
let clients = [];          // [{ uid, name }]
let unsubscribers = [];
let inFlight = 0;

const isTeam = () => me?.role === "team";

// ---------- Auth ----------
$("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginMsg").textContent = "";
  try {
    await signInWithEmailAndPassword(auth, $("email").value.trim(), $("password").value);
    $("password").value = "";
  } catch {
    $("loginMsg").textContent = "Login failed. Check your email and password.";
  }
});

$("reset").addEventListener("click", async () => {
  const email = $("email").value.trim();
  if (!email) { $("loginMsg").textContent = "Type your email first."; return; }
  try { await sendPasswordResetEmail(auth, email); } catch { /* same message either way */ }
  $("loginMsg").textContent = "If that account exists, a password email is on its way.";
});

$("logout").addEventListener("click", async () => {
  cards.forEach(flush);
  await signOut(auth);
});

onAuthStateChanged(auth, async (user) => {
  teardown();
  $("login").hidden = !!user;
  $("app").hidden = !user;
  if (!user) return;
  try {
    const profile = await getDoc(doc(db, "users", user.uid));
    if (!profile.exists() || !["team", "client"].includes(profile.data().role)) {
      throw new Error("no-profile");
    }
    me = { uid: user.uid, ...profile.data() };
    start();
  } catch {
    $("appMsg").textContent = "This account has no access yet. Ask your administrator.";
  }
});

function teardown() {
  unsubscribers.forEach((stop) => stop());
  unsubscribers = [];
  cards.forEach((c) => clearTimeout(c.timer));
  cards.clear();
  me = null;
  clients = [];
  $("projects").replaceChildren();
  $("appMsg").textContent = $("who").textContent = $("saveState").textContent = "";
  $("newProject").hidden = true;
  $("empty").hidden = true;
}

// ---------- Live data ----------
function start() {
  $("who").textContent = `${me.name} (${me.role})`;
  $("newProject").hidden = !isTeam();
  const fail = () => { $("appMsg").textContent = "Could not load data. Check the Firestore rules."; };

  if (isTeam()) {
    unsubscribers.push(onSnapshot(query(collection(db, "users"), where("role", "==", "client")), (snap) => {
      clients = snap.docs.map((d) => ({ uid: d.id, name: d.data().name }));
      cards.forEach(renderClients);
    }, fail));
  }

  // Clients may only query projects that list them; the rules enforce this.
  const source = isTeam()
    ? collection(db, "projects")
    : query(collection(db, "projects"), where("clientIds", "array-contains", me.uid));

  unsubscribers.push(onSnapshot(source, (snap) => {
    snap.docChanges().forEach((change) => {
      const id = change.doc.id;
      if (change.type === "removed") {
        const card = cards.get(id);
        if (card) { clearTimeout(card.timer); card.el.remove(); cards.delete(id); }
        return;
      }
      const card = cards.get(id) ?? createCard(id);
      card.data = change.doc.data({ serverTimestamps: "estimate" });
      render(card);
    });
    $("empty").hidden = cards.size > 0;
  }, fail));
}

$("newProject").addEventListener("click", async () => {
  try {
    await addDoc(collection(db, "projects"), {
      title: "Untitled project", status: "planning", description: "", notes: "", code: "",
      clientIds: [], updatedAt: serverTimestamp(), updatedBy: me.name
    });
  } catch {
    $("appMsg").textContent = "Could not create the project.";
  }
});

// ---------- Cards ----------
function createCard(id) {
  const el = $("projectTpl").content.firstElementChild.cloneNode(true);
  const card = { id, el, data: {}, pending: {}, timer: null, firstEdit: 0 };

  const select = el.querySelector("select");
  for (const [value, [label]] of Object.entries(STATES)) select.add(new Option(label, value));

  if (!isTeam()) {
    el.querySelectorAll(".team-only").forEach((n) => n.remove());
    el.querySelectorAll("textarea").forEach((n) => { n.readOnly = true; });
  } else {
    el.querySelectorAll("[data-field]").forEach((input) => {
      input.addEventListener("input", () => queueSave(card, input.dataset.field, input.value));
      input.addEventListener("blur", () => flush(card));
    });
    // Tab indents in the code box; Escape leaves it
    const code = el.querySelector(".code");
    code.addEventListener("keydown", (e) => {
      if (e.key === "Escape") code.blur();
      if (e.key !== "Tab" || e.shiftKey) return;
      e.preventDefault();
      code.setRangeText("  ", code.selectionStart, code.selectionEnd, "end");
      code.dispatchEvent(new Event("input"));
    });
    el.querySelector(".delete").addEventListener("click", async () => {
      if (!confirm(`Delete "${card.data.title}"? This cannot be undone.`)) return;
      clearTimeout(card.timer);
      card.pending = {};
      try { await deleteDoc(doc(db, "projects", id)); }
      catch { $("appMsg").textContent = "Could not delete the project."; }
    });
  }

  cards.set(id, card);
  $("projects").append(el);
  if (isTeam()) renderClients(card);
  return card;
}

function render(card) {
  const { el, data, pending } = card;
  const [label, color] = STATES[data.status] ?? STATES.planning;
  el.style.setProperty("--state", color);
  el.querySelector(".sumTitle").textContent = data.title || "Untitled project";
  el.querySelector(".badge").textContent = label;
  el.querySelector(".updated").textContent = data.updatedAt
    ? `${data.updatedBy} · ${data.updatedAt.toDate().toLocaleString()}` : "";

  el.querySelectorAll("[data-field]").forEach((input) => {
    const field = input.dataset.field;
    const value = data[field] ?? "";
    // Never overwrite text you are still typing
    if (field in pending || input.value === value) return;
    const focused = document.activeElement === input && "selectionStart" in input;
    const { selectionStart, selectionEnd, scrollTop } = input;
    input.value = value;
    if (focused) input.setSelectionRange(selectionStart, selectionEnd);
    input.scrollTop = scrollTop;
  });
  if (isTeam()) renderClients(card);
}

function renderClients(card) {
  const box = card.el.querySelector(".clients");
  if (!box) return;
  box.replaceChildren(...clients.map((c) => {
    const label = document.createElement("label");
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = card.data.clientIds?.includes(c.uid) ?? false;
    check.addEventListener("change", () =>
      write(card, { clientIds: check.checked ? arrayUnion(c.uid) : arrayRemove(c.uid) }));
    label.append(check, c.name);
    return label;
  }));
  if (!clients.length) box.textContent = "No client accounts yet.";
}

// ---------- Saving ----------
function queueSave(card, field, value) {
  card.pending[field] = value;
  card.firstEdit ||= Date.now();
  $("saveState").textContent = "Typing…";
  clearTimeout(card.timer);
  // Save after a 0.6s pause, or every 2s during nonstop typing
  const wait = Math.max(0, Math.min(600, card.firstEdit + 2000 - Date.now()));
  card.timer = setTimeout(() => flush(card), wait);
}

function flush(card) {
  clearTimeout(card.timer);
  card.firstEdit = 0;
  const changes = card.pending;
  if (!Object.keys(changes).length) return;
  card.pending = {};
  write(card, changes);
}

async function write(card, changes) {
  inFlight++;
  $("saveState").textContent = "Saving…";
  try {
    await updateDoc(doc(db, "projects", card.id),
      { ...changes, updatedAt: serverTimestamp(), updatedBy: me.name });
    inFlight--;
    if (!inFlight) $("saveState").textContent = "Saved";
  } catch {
    inFlight--;
    // Put unsaved text back so it is not lost
    for (const [field, value] of Object.entries(changes)) {
      const input = card.el.querySelector(`[data-field="${field}"]`);
      if (!input || field in card.pending) continue;
      card.pending[field] = value;
      input.value = value;
    }
    $("saveState").textContent = "Save failed. Copy your text, then type again to retry.";
  }
}

addEventListener("beforeunload", (e) => {
  const unsaved = inFlight || [...cards.values()].some((c) => Object.keys(c.pending).length);
  if (unsaved) e.preventDefault();
});
