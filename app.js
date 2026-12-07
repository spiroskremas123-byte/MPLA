import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, sendPasswordResetEmail, signOut }
  from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { getFirestore, collection, doc, getDoc, addDoc, updateDoc, deleteDoc, onSnapshot, query, where,
  serverTimestamp, arrayUnion, arrayRemove,
  getDocs, orderBy }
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
  cards.forEach(dispose);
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
        if (card) { dispose(card); card.el.remove(); cards.delete(id); }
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
    const ref = await addDoc(collection(db, "projects"), {
      title: "Untitled project", status: "planning", description: "", notes: "",
      clientIds: [], updatedAt: serverTimestamp(), updatedBy: me.name
    });
    reveal(ref.id);
  } catch {
    $("appMsg").textContent = "Could not create the project.";
  }
});

// ---------- Cards ----------
// Open a project, scroll to it and select its title, ready to rename
function reveal(id) {
  const card = cards.get(id);
  if (!card) return;
  card.el.open = true;
  card.el.scrollIntoView({ behavior: "smooth", block: "start" });
  const title = card.el.querySelector('[data-field="title"]');
  title.focus({ preventScroll: true });
  title.select();
}

function createCard(id) {
  const el = $("projectTpl").content.firstElementChild.cloneNode(true);
  const card = { id, el, data: {}, pending: {}, timer: null, firstEdit: 0, stopFiles: null, fileEls: new Map() };

  // Load a project's files only when it is opened (fewer database reads)
  el.addEventListener("toggle", () => { if (el.open && !card.stopFiles) watchFiles(card); });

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
    el.querySelector(".upload").addEventListener("change", (e) => uploadFiles(card, e.target));
    el.querySelector(".delete").addEventListener("click", async () => {
      if (!confirm(`Delete "${card.data.title}"? This cannot be undone.`)) return;
      clearTimeout(card.timer);
      card.pending = {};
      try {
        // Firestore does not delete subcollections by itself
        const files = await getDocs(collection(db, "projects", id, "files"));
        await Promise.all(files.docs.map((f) => deleteDoc(f.ref)));
        await deleteDoc(doc(db, "projects", id));
      }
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
  // Text typed in the old live code box stays visible at the bottom of the history
  if (data.code && !card.oldCode) {
    card.oldCode = fileEntry("Earlier live code", "", data.code);
    el.querySelector(".files").after(card.oldCode);
  }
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

// ---------- Files ----------
const MAX_CHARS = 200000;  // must match firestore.rules

function dispose(card) {
  clearTimeout(card.timer);
  card.stopFiles?.();
}

function fileEntry(name, info, content) {
  const entry = document.createElement("details");
  entry.className = "file";
  const summary = document.createElement("summary");
  const title = document.createElement("strong");
  title.textContent = name;
  const meta = document.createElement("small");
  meta.textContent = info;
  summary.append(title, meta);
  const pre = document.createElement("pre");
  pre.textContent = content;   // shown as text, never run as HTML
  entry.append(summary, pre);
  return entry;
}

function watchFiles(card) {
  const box = card.el.querySelector(".files");
  const msg = card.el.querySelector(".fileMsg");
  const source = query(collection(db, "projects", card.id, "files"), orderBy("createdAt"));

  card.stopFiles = onSnapshot(source, (snap) => {
    const keep = new Set();
    const ordered = snap.docs.map((d, index) => {
      const file = d.data({ serverTimestamps: "estimate" });
      keep.add(d.id);
      let entry = card.fileEls.get(d.id);
      if (!entry) {
        entry = fileEntry(file.name, "", file.content);
        if (isTeam()) {
          const remove = document.createElement("button");
          remove.className = "danger";
          remove.textContent = "Delete file";
          remove.addEventListener("click", async () => {
            if (!confirm(`Delete "${file.name}" from the history?`)) return;
            try { await deleteDoc(d.ref); }
            catch { msg.textContent = "Could not delete the file."; }
          });
          entry.append(remove);
        }
        card.fileEls.set(d.id, entry);
      }
      entry.querySelector("strong").textContent = `#${index + 1} ${file.name}`;
      entry.querySelector("small").textContent =
        `${file.uploadedBy} · ${file.createdAt.toDate().toLocaleString()}`;
      return entry;
    });
    card.fileEls.forEach((entry, id) => {
      if (!keep.has(id)) { entry.remove(); card.fileEls.delete(id); }
    });
    // Newest on top. Move only what is out of place, so open dropdowns stay put.
    ordered.reverse().forEach((entry, i) => {
      if (box.children[i] !== entry) box.insertBefore(entry, box.children[i] ?? null);
    });
  }, () => {
    msg.textContent = "Could not load files. Publish the new Firestore rules, then reload.";
  });
}

async function readText(file) {
  if (file.size > MAX_CHARS * 4) throw new Error("is too large");
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()); }
  catch { throw new Error("is not a text file"); }
  if (text.includes("\0")) throw new Error("is not a text file");
  if (text.length > MAX_CHARS) throw new Error("is too large");
  // Clients can read uploads, so stop the obvious secrets
  if (/^\.env|\.(pem|key)$/i.test(file.name) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) {
    throw new Error("looks like a secret key file");
  }
  return text;
}

async function uploadFiles(card, input) {
  const msg = card.el.querySelector(".fileMsg");
  const files = [...input.files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const problems = [];
  let done = 0;
  input.disabled = true;
  inFlight++;
  for (const file of files) {
    msg.textContent = `Uploading ${file.name}…`;
    try {
      const content = await readText(file);
      await addDoc(collection(db, "projects", card.id, "files"),
        { name: file.name, content, createdAt: serverTimestamp(), uploadedBy: me.name });
      done++;
    } catch (error) {
      problems.push(`${file.name} ${error.code ? "was rejected by the database" : error.message}`);
    }
  }
  inFlight--;
  input.disabled = false;
  input.value = "";
  msg.textContent = [`Uploaded ${done} of ${files.length}.`, ...problems].join(" ");
  if (done) write(card, {});  // refresh the project's "last updated"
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
