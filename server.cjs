require("dotenv").config();
const express = require("express");
const cors = require("cors");
const fetch = (...args) =>
  import("node-fetch").then(({ default: fetch }) => fetch(...args));
const fs = require("fs");
const path = require("path");

const app = express();

app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3002;
const CALENDAR_API = process.env.CALENDAR_API || "http://localhost:3001";

app.use(cors({
  origin: "*",
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "x-salon-id"]
}));
app.use(express.json());

/* ======================
   HELPER: salonId extraction
   (throws if missing; used per-request)
====================== */
function getSalonId(req) {
  const salonId = req.headers["x-salon-id"];
  if (!salonId) {
    throw new Error("Missing salonId");
  }
  return salonId;
}

/* ======================
   SESSION
====================== */
const sessions = {};
function resetSession(id) {
  sessions[id] = {
    step: "INTRO",
    readyForNextBooking: false,
    employeeId: null,
    serviceId: null,
    duration: null,
    date: null,
    reservationId: null,
    name: null,
    phone: null,
    email: null,
    _services: null,
    _singleSlot: null,
    _allowedSlots: null,
    _invalidAttempts: {}
  };
  return sessions[id];
}
function getSession(id) {
  return sessions[id] || resetSession(id);
}
/* ======================
   BOOKING RESET HELPERS
====================== */
function resetBookingState(s) {
  s.reservationId = null;
  s._allowedSlots = null;
  s._singleSlot = null;
  s.lastRequestedTime = null;
}

function goBackToDate(s) {
  resetBookingState(s);
  s.date = null;
  s.step = "ASK_DATE";
}

function goBackToService(s) {
  resetBookingState(s);
  s.serviceId = null;
  s.duration = null;
  s.date = null;
  s.step = "ASK_SERVICE";
}

function goBackToEmployee(s) {
  resetBookingState(s);
  s.employeeId = null;
  s.serviceId = null;
  s.duration = null;
  s.date = null;
  s.step = "ASK_EMPLOYEE";
}

/* ======================
   NOTE: Employee absences are the single source of truth in the calendar service.
   The previous in-memory "deactivated" store and toggle endpoint are removed.
   All checks below call the calendar API: GET /employee-absence/:employeeId
====================== */

/* ======================
   DIALOG RULES / KEYWORDS
====================== */
const AVAILABILITY_KEYWORDS = [
  "frei",
  "freie",
  "verfüg",
  "verfug",
  "noch was",
  "noch frei",
  "diese woche",
  "noch termine",
  "noch was frei",
  "hast du noch",
  "habt ihr noch",
  "gibt's noch",
  "gibt es noch",
  "verfügbar"
];

const FOLLOWUP_LATER_KEYWORDS = [
  "noch später",
  "danach noch",
  "noch später?",
  "hast du danach",
  "noch später?"
];

const CONFIRMATION_CHECK_KEYWORDS = [
  "fix",
  "fest",
  "bestätigt",
  "bestätigen",
  "ist der termin fix",
  "ist der termin bestätigt",
  "ist der termin fix?",
  "ist der termin bestätigt?"
];

const SPONTANEOUS_KEYWORDS = [
  "ohne termin",
  "spontan",
  "vorbeikommen",
  "reinschauen"
];

const SHORT_INTERJECTIONS = [
  "hm",
  "hmm",
  "mmh",
  "oh",
  "ach",
  "😅",
  "🙂",
  "ok",
  "okay",
  "äh",
  "ähm",
  "ok 👍",
  "👍"
];

const AMBIGUOUS_TIME_WORDS = [
  "gegen",
  "so um",
  "ungefähr",
  "ungefaehr",
  "ca",
  "circa",
  "früh",
  "frueh",
  "spät",
  "spaet",
  "abends",
  "morgens",
  "vormittags",
  "nachmittags",
  "mittag",
  "mittags",
  "abend",
  "vormittag",
  "nachmittag"
];

function containsAnyKeyword(txt, arr) {
  for (const a of arr) if (txt.includes(a)) return true;
  return false;
}

/* ======================
   UX PROMPTS / INTERNAL MARKERS / RESET
   (additive only — no logic changes)
====================== */
const PROMPTS = {
  NEED_DATE: "Bitte nenne mir einen konkreten Tag oder ein Datum.",
  NEED_TIME: "Bitte nenne mir eine konkrete Uhrzeit."
};

const INPUT_ERROR = {
  MISSING: "missing",
  AMBIGUOUS: "ambiguous",
  INVALID: "invalid"
};

function resetFlowResponse() {
  return "Kein Problem 😊 Lass uns kurz neu starten. Sag mir einfach, ob du einen Termin buchen möchtest.";
}

/* ======================
   HELPERS
====================== */
function formatDateLocal(d) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

// Helper to format nextFree for display in German long format (no internal change to nextFree)
function formatDateGermanLong(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  return d.toLocaleDateString("de-DE", {
    weekday: "long",
    day: "numeric",
    month: "long"
  });
}

function normalizeDate(input) {
  const txt = (input || "").trim().toLowerCase();

  // ⛔ Ambiguous weekday: today vs next week
  const weekdays = ["sonntag","montag","dienstag","mittwoch","donnerstag","freitag","samstag"];
  const todayIdx = new Date().getDay();
  const todayName = weekdays[todayIdx];

  if (txt === todayName || txt === `am ${todayName}`) {
    return "__AMBIGUOUS_TODAY_WEEKDAY__";
  }

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()); // local midnight

  if (txt === "heute") return formatDateLocal(today);
  if (txt === "morgen") {
    const d = new Date(today);
    d.setDate(d.getDate() + 1);
    return formatDateLocal(d);
  }
  if (txt === "übermorgen" || txt === "uebermorgen") {
    const d = new Date(today);
    d.setDate(d.getDate() + 2);
    return formatDateLocal(d);
  }

  const days = ["sonntag", "montag", "dienstag", "mittwoch", "donnerstag", "freitag", "samstag"];
  const foundDay = days.find((d) => txt.includes(d));
  if (foundDay) {
    const current = today.getDay();
    const target = days.indexOf(foundDay);
    let diff = (target - current + 7) % 7;
    if (diff === 0) diff = 7;
    const d = new Date(today);
    d.setDate(today.getDate() + diff);
    return formatDateLocal(d);
  }

  // Explicit numeric date dd.mm.yyyy
  const m = txt.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;

  // Word date: "29. Januar" optional year
  const monthMap = {
    januar: 0,
    februar: 1,
    märz: 2,
    maerz: 2,
    april: 3,
    mai: 4,
    juni: 5,
    juli: 6,
    august: 7,
    september: 8,
    oktober: 9,
    november: 10,
    dezember: 11
  };

  const wordDate = txt.match(
    /(\d{1,2})\.?\s*(januar|februar|märz|maerz|april|mai|juni|juli|august|september|oktober|november|dezember)(?:\s*(\d{4}))?/
  );

  if (wordDate) {
    const day = parseInt(wordDate[1], 10);
    const month = monthMap[wordDate[2]];
    const year = wordDate[3] ? parseInt(wordDate[3], 10) : today.getFullYear();

    const d = new Date(year, month, day);
    if (isNaN(d)) return null;

    const dLocal = new Date(d.getFullYear(), d.getMonth(), d.getDate());

    return formatDateLocal(dLocal);
  }

  return null;
}

function normalizeTime(input) {
  if (!input) return null;
  const txt = input.toLowerCase();

  // 🔒 allow soft corrections like "doch 12 uhr", "ok dann 12"
  const cleaned = txt.replace(/^((doch|ne|nee|ok|okay|dann)\s+)+/i, "").trim();

  if (containsAnyKeyword(cleaned, AMBIGUOUS_TIME_WORDS)) return null;

  let s = cleaned.replace("uhr", "").trim();
  s = s.replace(/\s+/g, " ");
  let h, m = 0;
  if (s.includes("halb")) {
    const parts = s.match(/halb\s*(\d{1,2})/);
    if (parts) {
      h = parseInt(parts[1]) - 1;
      m = 30;
    } else {
      return null;
    }
  } else if (s.includes("viertel nach")) {
    const parts = s.match(/viertel nach\s*(\d{1,2})/);
    if (parts) {
      h = parseInt(parts[1]);
      m = 15;
    } else {
      return null;
    }
  } else if (s.includes("viertel vor")) {
    const parts = s.match(/viertel vor\s*(\d{1,2})/);
    if (parts) {
      h = parseInt(parts[1]) - 1;
      m = 45;
    } else {
      return null;
    }
  } else {
    const n = s.match(/^(\d{1,2})([:.]?(\d{1,2}))?$/);
    if (n) {
      h = parseInt(n[1], 10);
      m = n[3] ? parseInt(n[3], 10) : 0;
    } else {
      return null;
    }
  }

  if (isNaN(h) || h < 0 || h > 23 || isNaN(m) || m < 0 || m > 59) return null;

  let roundMin = Math.round(m / 15) * 15;
  if (roundMin === 60) {
    h += 1;
    roundMin = 0;
  }
  if (h > 23) return null;
  return `${String(h).padStart(2, "00")}:${String(roundMin).padStart(2, "00")}`;
}

function timeToMinutes(t) {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}
function minutesToTime(mins) {
  return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
}
function padTime(t) { const [h, m] = t.split(":"); return `${h.padStart(2, "0")}:${m.padStart(2, "0")}`; }
function isValidEmail(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e); }

/* ======================
   SLOT FINDER
   (modified: accepts salonId and KB; all calendar fetches forward salonId header)
====================== */
async function findNearbySlots(date, employeeId, duration, baseTime, salonId, KB) {
  // 🔒 Past-time guard for today (rounded to next quarter)
  const now = new Date();
  const todayStr = formatDateLocal(now);
  const isToday = date === todayStr;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const minAllowedStart = isToday
    ? Math.ceil(nowMinutes / 15) * 15
    : 0;

  // fetch all appointments once
  const r = await fetch(`${CALENDAR_API}/appointments`, { headers: { "x-salon-id": salonId } });
  const appts = await r.json();
  const busy = appts.filter(
    (a) =>
      a.date === date &&
      a.employeeId === employeeId &&
      ["RESERVED", "REQUESTED", "CONFIRMED"].includes(a.status)
  );

  const dayMap = {
    0: "sonntag",
    1: "montag",
    2: "dienstag",
    3: "mittwoch",
    4: "donnerstag",
    5: "freitag",
    6: "samstag"
  };
  // use local midnight to avoid timezone weekday shifts
  const dayKey = dayMap[new Date(date + "T00:00:00").getDay()];
  const openingStr = KB.oeffnungszeiten.zeiten[dayKey];
  if (!openingStr || openingStr === "geschlossen") return [];

  const [startStr, endStr] = openingStr.split(/\s*[–—-]\s*/);
  const startM = timeToMinutes(startStr);
  const endM = timeToMinutes(endStr);

  const baseM = timeToMinutes(baseTime);
  const MAX_OFFSET = 90;
  const STEP = 15;
  const results = [];

  // Helper to check overlap
  const isFree = (t) => {
    if (isToday && t < minAllowedStart) return false;
    if (t < startM) return false;
    if (t + duration > endM) return false;
    return !busy.some((a) => {
      const aStart = timeToMinutes(a.startTime);
      const aEnd = timeToMinutes(a.endTime);
      return !(t + duration <= aStart || t >= aEnd);
    });
  };

  // 1) Search forward from baseTime up to +MAX_OFFSET (inclusive), step STEP
  for (let offset = 0; offset <= MAX_OFFSET; offset += STEP) {
    const t = baseM + offset;
    // stop if start beyond end (no further valid slots)
    if (t + duration > endM) break;
    if (isFree(t)) {
      results.push(t);
      if (results.length >= 3) break;
    }
  }
  if (results.length > 0) {
    // return up to 3, chronological ascending
    return results.slice(0, 3).sort((a, b) => a - b).map(minutesToTime);
  }

  // 2) If none found forward, search backward from baseTime down to -MAX_OFFSET
  const back = [];
  for (let offset = STEP; offset <= MAX_OFFSET; offset += STEP) {
    const t = baseM - offset;
    if (t < startM) break; // earlier than opening -> stop
    if (t + duration > endM) continue; // would overflow closing (unlikely, but safe)
    if (isFree(t)) {
      back.push(t);
      if (back.length >= 3) break;
    }
  }

  if (back.length > 0) {
    // sort ascending (earlier -> later) and return up to 3
    return back.sort((a, b) => a - b).slice(0, 3).map(minutesToTime);
  }

  // none found within +/- MAX_OFFSET
  return [];
}

/* ======================
   INFO-QUESTION HANDLING + OpenAI pieces (guarded)
   modified: functions accept salonId and KB where needed
====================== */
const INFO_KEYWORDS = {
  open: ["öff", "offen", "öffnungszeiten", "zeiten", "wann"],
  address: ["adresse", "wo", "finden", "standort", "anschrift"],
  price: ["preis", "kosten", "wie viel", "tarif"],
  park: ["park", "parken", "parkplatz"],
  services: ["leistung", "leistungen", "service", "services", "haarschnitt", "farbe"],
  contact: ["telefon", "tel", "kontakt", "mail", "e-mail", "email"],
  staff: ["mitarbeiter", "wer", "team", "personal"]
};

async function getServicesText(salonId) {
  try {
    const r = await fetch(`${CALENDAR_API}/services`, { headers: { "x-salon-id": salonId } });
    const services = await r.json();
    if (!Array.isArray(services) || services.length === 0) return "Unsere Leistungen sind in den Salon‑Informationen hinterlegt. Ich nenne dir gern einzelne Leistungen, wenn du magst.";
    return services.map(s => `${s.name} (${s.durationM} Min)`).join("; ");
  } catch {
    return "Ich kann gerade nicht auf die Leistungsdaten zugreifen. Bitte später noch einmal versuchen.";
  }
}

async function getStaffText(salonId) {
  try {
    const r = await fetch(`${CALENDAR_API}/employees`, { headers: { "x-salon-id": salonId } });
    const emps = await r.json();
    if (!Array.isArray(emps) || emps.length === 0) return "Im Moment kann ich keine Mitarbeiterliste anzeigen.";
    return "Unsere Mitarbeiter sind: " + emps.map(e => e.name).join(", ");
  } catch {
    return "Ich kann gerade nicht auf die Mitarbeiterdaten zugreifen. Bitte später noch einmal versuchen.";
  }
}

function getContactText(KB) {
  if (KB?.kontakt) {
    const k = KB.kontakt;
    const parts = [];
    if (k.adresse) parts.push(k.adresse);
    if (k.telefon) parts.push(`Tel: ${k.telefon}`);
    if (k.email) parts.push(`E-Mail: ${k.email}`);
    return `Kontakt: ${parts.join(" — ")}`;
  }
  return "Unsere Kontaktdaten findest du in den Salon‑Informationen.";
}

function getAddressText(KB) {
  if (KB?.adresse) return `Adresse: ${KB.adresse}`;
  if (KB?.kontakt?.adresse) return `Adresse: ${KB.kontakt.adresse}`;
  return "Unsere Adresse findest du in den Salon‑Informationen.";
}

function getParkingText(KB) {
  if (KB?.parkplatz) return `Parkmöglichkeiten: ${KB.parkplatz}`;
  return "Parkmöglichkeiten: In der nähereren Umgebung gibt es öffentliche Parkplätze. Weitere Details findest du in den Salon‑Informationen.";
}

const OPENAI_SYSTEM_PROMPT = `...`; // omitted for brevity

async function callOpenAIForInfo(question, step, kbSubset) {
  const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
  if (!OPENAI_API_KEY) return null;
  try {
    const resp = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: "gpt-4-0613",
        messages: [
          { role: "system", content: OPENAI_SYSTEM_PROMPT },
          { role: "user", content: JSON.stringify({ question, step, kb: kbSubset }) }
        ],
        temperature: 0.0,
        max_tokens: 220
      })
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const assistantMessage = data?.choices?.[0]?.message?.content;
    if (!assistantMessage || typeof assistantMessage !== "string") return null;
    return assistantMessage.trim();
  } catch (err) {
    return null;
  }
}

/* ======================
   UTILITY: prompt for the current step
====================== */
function promptForStep(s) {
  switch (s.step) {
    case "CHOOSE_ACTION":
      return "Was möchtest du tun? 📅 Termin buchen";
    case "ASK_EMPLOYEE":
      return "Bei wem möchtest du den Termin buchen?";
    case "ASK_SERVICE":
      return "Welche Leistung möchtest du buchen?";
    case "ASK_DATE":
      return "An welchem Tag möchtest du kommen?";
    case "ASK_TIME":
      return PROMPTS.NEED_TIME;
    case "ASK_NAME":
      return "Wie lautet dein vollständiger Name?";
    case "ASK_PHONE":
      return "Wie ist deine Telefonnummer?";
    case "ASK_EMAIL":
      return "Und deine E-Mail-Adresse?";
    default:
      return "Ich begleite dich gern bei deiner Terminbuchung.";
  }
}

/* ======================
   INVALID-ATTEMPT COUNTER + SOFT RESET HELPER
====================== */
function incrementInvalidAttemptAndMaybeReset(s, stepName) {
  if (!s._invalidAttempts) s._invalidAttempts = {};
  s._invalidAttempts[stepName] = (s._invalidAttempts[stepName] || 0) + 1;
  if (s._invalidAttempts[stepName] >= 3) {
    s.step = "INTRO";
    s._invalidAttempts = {};
    return true;
  }
  return false;
}

/* ======================
   TRANSITION HELPER
====================== */
function transitionTo(s, newStep) {
  const prev = s.step;
  s.step = newStep;
  if (s._invalidAttempts && prev && Object.prototype.hasOwnProperty.call(s._invalidAttempts, prev)) {
    delete s._invalidAttempts[prev];
  }
}

// zentraler Send-Wrapper für Back-Button
function send(res, session, payload) {
  return res.json(
    attachBackButtonIfInFlow(payload, session)
  );
}

/* ======================
   INFO QUESTION CONTEXT CHECK
   modified: uses normalizeDate/Time only
====================== */
function isInfoQuestionInContext(msg, s) {
  if (!msg || typeof msg !== "string") return false;
  const txt = msg.toLowerCase();
  const anyInfo = Object.values(INFO_KEYWORDS).some(arr => containsAnyKeyword(txt, arr));
  if (!anyInfo) return false;
  if (s.step === "ASK_DATE") {
    if (normalizeDate(msg)) return false;
    return true;
  }
  if (s.step === "ASK_TIME") {
    if (normalizeTime(msg)) return false;
    return true;
  }
  if (s.step === "ASK_SERVICE") {
    if (/^\d+$/.test(msg)) return false;
    if (s._services && s._services.find(x => x.name.toLowerCase() === txt)) return false;
    return true;
  }
  if (s.step === "ASK_EMAIL") {
    if (isValidEmail(msg)) return false;
    return true;
  }
  if (s.step === "ASK_PHONE") {
    if (/^[+\d][\d\s\-()]{4,}$/.test(msg)) return false;
    return true;
  }

  // If user is typing their name, a time like "ne doch 16" must NOT be treated as an info question.
  if (s.step === "ASK_NAME") {
    if (normalizeTime(msg)) return false;
  }

  return true;
}

/* ======================
   HELP: answer info question (local)
   now requires salonId and KB
====================== */
async function answerInfoQuestionLocal(msg, salonId, KB) {
  const txt = (msg || "").toLowerCase();

  if (containsAnyKeyword(txt, INFO_KEYWORDS.open)) {
    if (KB?.oeffnungszeiten) return formatOpeningHours(KB.oeffnungszeiten);
    return "Unsere Öffnungszeiten stehen in den Salon‑Informationen.";
  }
  if (containsAnyKeyword(txt, INFO_KEYWORDS.address)) return getAddressText(KB);
  if (containsAnyKeyword(txt, INFO_KEYWORDS.contact)) return getContactText(KB);
  if (containsAnyKeyword(txt, INFO_KEYWORDS.park)) return getParkingText(KB);
  if (containsAnyKeyword(txt, INFO_KEYWORDS.staff)) return await getStaffText(salonId);
  if (containsAnyKeyword(txt, INFO_KEYWORDS.services)) return await getServicesText(salonId);

  return null;
}

/* ======================
   NEW: formatOpeningHours helper
====================== */
function formatOpeningHours(oeffnungszeiten) {
  if (!oeffnungszeiten?.zeiten) {
    return "Unsere Öffnungszeiten sind aktuell nicht hinterlegt.";
  }

  const z = oeffnungszeiten.zeiten;
  const lines = [];

  if (
    z.montag &&
    z.dienstag &&
    z.mittwoch &&
    z.donnerstag &&
    z.freitag &&
    z.montag === z.dienstag &&
    z.montag === z.mittwoch &&
    z.montag === z.donnerstag &&
    z.montag === z.freitag
  ) {
    lines.push(`Montag–Freitag: ${z.montag}`);
  } else {
    if (z.montag) lines.push(`Montag: ${z.montag}`);
    if (z.dienstag) lines.push(`Dienstag: ${z.dienstag}`);
    if (z.mittwoch) lines.push(`Mittwoch: ${z.mittwoch}`);
    if (z.donnerstag) lines.push(`Donnerstag: ${z.donnerstag}`);
    if (z.freitag) lines.push(`Freitag: ${z.freitag}`);
  }

  if (z.samstag) lines.push(`Samstag: ${z.samstag}`);
  if (z.sonntag) lines.push(`Sonntag: ${z.sonntag}`);

  return `Unsere Öffnungszeiten:\n${lines.join("\n")}`;
}

/* ======================
   Helper: fetch employee absence from calendar backend
   now requires salonId in headers
====================== */
/* ======================
   Helper: build absence text
====================== */
function buildAbsenceText({ employeeName, reason, until }) {
  let reply = `${employeeName} ist aktuell nicht verfügbar.`;

  if (reason) {
    reply += `\nGrund: ${reason}`;
  }

  if (until) {
    reply += `\nVoraussichtlich bis: ${formatDateDE(until)}`;
  }

  reply += `\n\nBitte wähle einen anderen Mitarbeiter.`;
  return reply;
}
function attachBackButtonIfInFlow(response, session) {
  if (!response) return response;

  const FLOW_STEPS = [
    "ASK_SERVICE",
    "ASK_EMPLOYEE",
    "ASK_DATE",
    "ASK_TIME",
    "ASK_NAME",
    "ASK_PHONE",
    "ASK_EMAIL",
    "CONFIRM_TODAY_OR_NEXT_WEEK"
  ];

  if (!FLOW_STEPS.includes(session.step)) {
    return response;
  }

  const backButton = {
    title: "⬅️ Zurück",
    payload: "anderer tag"
  };

  if (!response.buttons) {
    response.buttons = [backButton];
  } else {
    const alreadyExists = response.buttons.some(
      b => b.payload === "anderer tag"
    );
    if (!alreadyExists) {
      response.buttons.push(backButton);
    }
  }

  return response;
}

function formatDateDE(dateStr) {
  try {
    const d = new Date(dateStr + "T00:00:00");
    return d.toLocaleDateString("de-DE");
  } catch {
    return dateStr;
  }
}

async function fetchEmployeeAbsence(employeeId, salonId) {
  try {
    const resp = await fetch(`${CALENDAR_API}/employee-absence/${employeeId}`, { headers: { "x-salon-id": salonId } });
    if (!resp.ok) return { active: false, reason: null, until: null };
    const data = await resp.json();
    return {
      active: !!data.active,
      reason: data.reason ?? null,
      until: data.until ?? null
    };
  } catch (err) {
    return { active: false, reason: null, until: null };
  }
}

/* ======================
   Helper: map calendar error payloads to user-friendly bot replies
====================== */
function mapCalendarErrorToReply(body) {
  console.log("🧠 DEBUG mapCalendarErrorToReply input:", body);

  if (!body || typeof body !== "object") return null;

  if (body.error === "TIME_IN_PAST") {
    return null;
  }

  if (body.error === "DATE_IN_PAST") {
    return "Dieses Datum liegt bereits in der Vergangenheit. Bitte wähle ein zukünftiges Datum.";
  }

  return null;
}

/* ======================
   Helper: find next free day
   now accepts salonId and forwards it
====================== */
async function findNextFreeDay(startDate, employeeId, duration, salonId) {
  try {
    const start = new Date(startDate + "T00:00:00");
    for (let i = 1; i <= 40; i++) {
      const d = new Date(start);
      d.setDate(start.getDate() + i);
      const dateStr = formatDateLocal(d);
      try {
        const r = await fetch(
          `${CALENDAR_API}/day-has-availability?date=${dateStr}&employeeId=${employeeId}&duration=${duration}`,
          { headers: { "x-salon-id": salonId } }
        );
        if (!r.ok) continue;
        const body = await r.json();
        if (body && body.available === true) return dateStr;
      } catch (err) {
        // ignore and continue
      }
    }
  } catch (err) {
    // ignore
  }
  return null;
}

/* ======================
   NEW Helper: detect CLOSED_DAY in calendar responses
====================== */
function isClosedDayResponse(body) {
  return body && body.reason === "CLOSED_DAY";
}

/* ======================
   CLOSED_DAY handler
====================== */
function handleClosedDay(session, dateStr, closedReason) {
  // Zurück zur Datumsauswahl
  session.reservationId = null;
  session._allowedSlots = null;
  session._singleSlot = null;
  session.lastRequestedTime = null;
  session.date = null;
  session.step = "ASK_DATE";
  session._invalidAttempts = {};

  let reply =
`Dieser Tag wurde soeben vom Salon geschlossen.
📅 ${formatDateGermanLong(dateStr)}`;

  if (closedReason) {
    reply += `\nGrund: ${closedReason}`;
  }

  reply += "\n\nIch helfe dir gern, einen neuen Termin zu finden.\nWelchen anderen Tag möchtest du wählen?";

  return {
    reply,
    buttons: [{ title: "Anderen Tag wählen", payload: "anderer tag" }]
  };
}

/* ======================
   CHAT FLOW
   IMPORTANT: per-request KB loaded and salonId forwarded to all calendar calls
====================== */
app.post("/api/chat", async (req, res) => {
  // --- load salonId and KB per request (required) ---
  let salonId;
  try {
    salonId = getSalonId(req);
  } catch (err) {
    return res.status(400).json({ reply: "Salon-ID fehlt." });
  }

  const KB_PATH = path.join(__dirname, "data", "salons", `${salonId}.json`);
  if (!fs.existsSync(KB_PATH)) {
    return res.status(404).json({ reply: "Salon nicht gefunden." });
  }

  const KB = JSON.parse(fs.readFileSync(KB_PATH, "utf8"));
  // --- end per-request KB load ---

  const { message = "", session_id } = req.body;
  const raw = (message || "").trim();
  const msg = raw;
  const txt = msg.toLowerCase();
  const s = getSession(session_id);

  // Debug log inserted as requested
  console.log("🧭 CHAT DEBUG", {
    salonId,

    step: s.step,
    msg,
    normalizedTime: normalizeTime(msg),
    normalizedDate: normalizeDate(msg),
    reservationId: s.reservationId,
    lastRequestedTime: s.lastRequestedTime,
    inFlow: [
      "ASK_EMPLOYEE",
      "ASK_SERVICE",
      "ASK_DATE",
      "ASK_TIME",
      "ASK_NAME",
      "ASK_PHONE",
      "ASK_EMAIL",
      "SINGLE_SLOT_CONFIRM",
      "CONFIRM_TODAY_OR_NEXT_WEEK"
    ].includes(s.step)
  });

 // Optional extra debug before DATE-CORRECTION GUARD
console.log("🛑 DATE CORRECTION GUARD CHECK", {
  salonId,
  step: s.step,
  msg,
  correctedDate: normalizeDate(msg),
  currentDate: s.date
});

// 🔒 GLOBAL CLOSED_DAY GUARD
// Wenn während eines laufenden Buchungsflows der Tag inzwischen geschlossen wurde,
// muss der Flow sofort sauber abgebrochen werden.
if (s.date && s.employeeId && s.duration) {
  try {
    const r = await fetch(
      `${CALENDAR_API}/day-has-availability?date=${s.date}&employeeId=${s.employeeId}&duration=${s.duration}`,
      { headers: { "x-salon-id": salonId } }
    );
    const data = await r.json();

    if (isClosedDayResponse(data)) {
      return res.json(handleClosedDay(s, s.date, data.closedReason ?? null));
    }
  } catch {
    // bewusst leer: bei Fehler kein Blockieren des Flows
  }
}

const IN_FLOW = [
  "ASK_EMPLOYEE",
  "ASK_SERVICE",
  "ASK_DATE",
  "ASK_TIME",
  "ASK_NAME",
  "ASK_PHONE",
  "ASK_EMAIL",
  "SINGLE_SLOT_CONFIRM",
  "CONFIRM_TODAY_OR_NEXT_WEEK"
].includes(s.step);

// 🔁 GLOBAL DATE-CORRECTION GUARD
// Wenn der Nutzer mitten im Flow ein neues Datum nennt,
// gilt das immer als bewusste Korrektur.
// AUSNAHME: In ASK_DATE darf ein heute genannter Wochentag
// ("montag" am Montag) NICHT automatisch korrigiert werden,
// damit die Today-or-Next-Week-Abfrage greifen kann.
if (IN_FLOW) {
  if (s.step === "CONFIRM_TODAY_OR_NEXT_WEEK") {
    // Date correction here deliberately suppressed
  } else {
    const correctedDate = normalizeDate(msg);

    const weekdays = [
      "sonntag",
      "montag",
      "dienstag",
      "mittwoch",
      "donnerstag",
      "freitag",
      "samstag"
    ];
    const todayName = weekdays[new Date().getDay()];

    const isAmbiguousTodayWeekday =
      s.step === "ASK_DATE" &&
      (msg === todayName || msg === `am ${todayName}`);

   if (
  correctedDate &&
  correctedDate !== "__AMBIGUOUS_TODAY_WEEKDAY__" &&
  correctedDate !== s.date &&
  !isAmbiguousTodayWeekday &&
  s.step !== "ASK_DATE"   // 🔒 wichtig: nicht im normalen Datumsschritt auslösen
)
 {
      try {
        const r = await fetch(
          `${CALENDAR_API}/day-has-availability?date=${correctedDate}&employeeId=${s.employeeId}&duration=${s.duration}`,
          { headers: { "x-salon-id": salonId } }
        );
        const data = await r.json();

        if (data?.reason === "CLOSED_DAY") {
          return res.json(handleClosedDay(s, correctedDate, data.closedReason ?? null));
        }
      } catch (err) {
        console.error("Fehler beim Closed-Day-Check:", err);
      }

      s.date = correctedDate;
      s._allowedSlots = null;
      s._singleSlot = null;
      s.lastRequestedTime = null;
      s.reservationId = null;
      transitionTo(s, "ASK_DATE");

      return res.json({
        reply: `Alles klar 👍 Dann wechseln wir auf ${formatDateGermanLong(correctedDate)}.`
      });
    }
  }
}


/* ======================
   FLOW INTERRUPTION GUARD
   (user wants to change direction mid-booking)
====================== */
const FLOW_INTERRUPT_KEYWORDS = {
  CHANGE_DAY: ["anderer tag", "anderen tag", "tag ändern", "zurück"],
  CHANGE_SERVICE: ["andere leistung", "leistung ändern"],
  WAIT: ["warte", "moment", "einen moment"]
};

function matchesAny(txt, arr) {
  return arr.some(k => txt.includes(k));
}

// 🔁 Nutzer will bewusst umsteuern
if (IN_FLOW) {
  const lower = txt;

  // ▶ anderen Tag wählen
 if (matchesAny(lower, FLOW_INTERRUPT_KEYWORDS.CHANGE_DAY)) {

  // Schrittabhängiger Rücksprung
  if (s.step === "ASK_SERVICE") {
    goBackToEmployee(s);
    return res.json({ reply: "Alles klar. Bei wem möchtest du den Termin buchen?" });
  }

  if (s.step === "ASK_DATE") {
    goBackToService(s);
    return res.json({ reply: "Alles klar. Welche Leistung möchtest du buchen?" });
  }

  if (s.step === "ASK_TIME") {
    goBackToDate(s);
    return res.json({ reply: "Alles klar. Welchen anderen Tag möchtest du wählen?" });
  }

  if (s.step === "ASK_NAME") {
    s.reservationId = null;
    transitionTo(s, "ASK_TIME");
    return res.json({ reply: "Alles klar. Welche Uhrzeit passt dir?" });
  }

  if (s.step === "ASK_PHONE") {
    transitionTo(s, "ASK_NAME");
    return res.json({ reply: "Alles klar. Wie lautet dein Name?" });
  }

  if (s.step === "ASK_EMAIL") {
    transitionTo(s, "ASK_PHONE");
    return res.json({ reply: "Alles klar. Wie lautet deine Telefonnummer?" });
  }

  // Fallback
  goBackToDate(s);
  return res.json({
    reply: "Alles klar 😊 Welchen anderen Tag möchtest du wählen?"
  });
}

  // ▶ andere Leistung wählen
  if (matchesAny(lower, FLOW_INTERRUPT_KEYWORDS.CHANGE_SERVICE)) {
  goBackToService(s);

  return res.json({
    reply: "Kein Problem. Welche andere Leistung möchtest du buchen?",
    buttons: s._services?.map((x, i) => ({
      title: `${x.name} (${x.durationM} Min)`,
      payload: String(i + 1)
    }))
  });
}


  // ▶ bewusstes Pausieren
  if (matchesAny(lower, FLOW_INTERRUPT_KEYWORDS.WAIT)) {
    return res.json({
      reply: "Alles gut 🙂 Sag einfach Bescheid, wenn wir weitermachen sollen."
    });
  }
}

const BOOKING_INTENT = /(^|\s)(termin|termin buchen|termin machen|termin vereinbaren|nochmal termin|erneut termin|nochmal buchen)(\s|$)/i.test(txt) ||
  /ich möchte.*termin/i.test(txt);

// CONFIRM_TODAY_OR_NEXT_WEEK — simplified: buttons only set the date and delegate to ASK_DATE for all checks
if (s.step === "CONFIRM_TODAY_OR_NEXT_WEEK") {
  const p = txt.trim();

  let chosenDate = null;

  if (p === "today" || p === "heute") {
    const today = new Date();
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    chosenDate = formatDateLocal(d);
  }

  if (
    p === "next_week" ||
    p === "nächste woche" ||
    p === "naechste woche" ||
    p === "next week"
  ) {
    const today = new Date();
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    d.setDate(d.getDate() + 7);
    chosenDate = formatDateLocal(d);
  }

  if (!chosenDate) {
    const dayCap =
      (s._pendingWeekday || "").charAt(0).toUpperCase() +
      (s._pendingWeekday || "").slice(1);

    return res.json({
      reply: `Meintest du heute oder nächsten ${dayCap}?`,
      buttons: [
        { title: "Heute", payload: "today" },
        { title: "Nächste Woche", payload: "next_week" }
      ]
    });
  }

  // 👉 Datum ist jetzt eindeutig
  s.date = chosenDate;
  s._pendingWeekday = null;

  // 🔒 HARD GUARD: "Heute" nur erlauben, wenn der Salon JETZT laut KB offen ist
  const todayStr = formatDateLocal(new Date());

  if (chosenDate === todayStr) {
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();

    const dayMap = {
      0: "sonntag",
      1: "montag",
      2: "dienstag",
      3: "mittwoch",
      4: "donnerstag",
      5: "freitag",
      6: "samstag"
    };

    const dayKey = dayMap[now.getDay()];
    const openingStr = KB?.oeffnungszeiten?.zeiten?.[dayKey];

    // heute laut KB grundsätzlich geschlossen
    if (!openingStr || openingStr === "geschlossen") {
      s.date = null;
      s.step = "ASK_DATE";
      return res.json({
        reply: "❌ Heute ist der Salon geschlossen. Bitte wähle einen anderen Tag.",
        buttons: [{ title: "Anderen Tag wählen", payload: "anderer tag" }]
      });
    }

    const [, endStr] = openingStr.split(/\s*[–—-]\s*/);
    const endM = timeToMinutes(endStr);

    // jetzt ist nach Feierabend
    if (nowMinutes >= endM) {
      s.date = null;
      s.step = "ASK_DATE";
      return res.json({
        reply: "❌ Heute sind leider keine Termine mehr möglich. Bitte wähle einen anderen Tag.",
        buttons: [{ title: "Anderen Tag wählen", payload: "anderer tag" }]
      });
    }
  }

  // KB-Entscheidung erfolgt ausschließlich in ASK_TIME
  transitionTo(s, "ASK_TIME");

  return res.json({
    reply: "Alles klar 👍 Welche Uhrzeit passt dir?"
  });
}

if (!IN_FLOW && s.readyForNextBooking && BOOKING_INTENT) {
  s.readyForNextBooking = false;
  transitionTo(s, "ASK_EMPLOYEE");
  const emps = await fetch(`${CALENDAR_API}/employees`, { headers: { "x-salon-id": salonId } }).then(r => r.json());
  return res.json({
    reply: "Gerne 😊 Bei wem möchtest du den Termin buchen?",
    buttons: emps.map(e => ({ title: e.name, payload: e.name }))
  });
}

  if (IN_FLOW) {
    const isInfo = isInfoQuestionInContext(msg, s);
    if (isInfo) {
      const infoAnswer = await answerInfoQuestionLocal(msg, salonId, KB) || (await callOpenAIForInfo ? await callOpenAIForInfo(msg, s.step, { kb: KB }) : null);
      const infoText = infoAnswer || "Das kann ich dazu gerade nicht detailliert beantworten.";
      return res.json({ reply: `${infoText}\n\n${promptForStep(s)}` });
    }
  }

  if (!IN_FLOW) {
    if (containsAnyKeyword(txt, SPONTANEOUS_KEYWORDS)) {
      return res.json({ reply: "Für einen reibungslosen Ablauf empfehlen wir einen Termin. Lass uns gern weitermachen." });
    }
    if (containsAnyKeyword(txt, SHORT_INTERJECTIONS)) {
      return res.json({ reply: "Sag mir einfach, wenn du einen Termin buchen möchtest 😊" });
    }
    if (containsAnyKeyword(txt, CONFIRMATION_CHECK_KEYWORDS)) {
      return res.json({ reply: "Deine Anfrage ist eingegangen – wir melden uns zeitnah." });
    }
    if (containsAnyKeyword(txt, FOLLOWUP_LATER_KEYWORDS)) {
      return res.json({ reply: "Möchtest du eine andere Uhrzeit ausprobieren?" });
    }
    if (containsAnyKeyword(txt, AVAILABILITY_KEYWORDS)) {
      const dateCandidate = normalizeDate(msg);
      if (!dateCandidate) {
        return res.json({ reply: PROMPTS.NEED_TIME });
      }
    }
    if (isInfoQuestionInContext(msg, s)) {
      const servicesText = await answerInfoQuestionLocal(msg, salonId, KB);
      if (servicesText) {
        return res.json({ reply: `${servicesText}\n\nSag mir einfach, wenn du einen Termin buchen möchtest 😊` });
      }
      return res.json({ reply: "Entschuldigung, das kann ich gerade nicht beantworten. Sag mir einfach, wenn du einen Termin buchen möchtest 😊" });
    }
  }

  if (s.step === "INTRO" && !s.readyForNextBooking) {
    transitionTo(s, "CHOOSE_ACTION");
    return res.json({
      reply: "Hallo 👋 Ich unterstütze dich gern bei deiner Terminbuchung oder bei offenen Fragen zum Salon.",
      buttons: [{ title: "📅 Termin buchen", payload: "termin" }]
    });
  }

  if (s.step === "CHOOSE_ACTION") {
    if (msg === "termin" || BOOKING_INTENT) {
      transitionTo(s, "ASK_EMPLOYEE");
      const emps = await fetch(`${CALENDAR_API}/employees`, { headers: { "x-salon-id": salonId } }).then(r => r.json());
      return res.json({
        reply: "Bei wem möchtest du deinen Termin buchen?",
        buttons: emps.map(e => ({ title: e.name, payload: e.name }))
      });
    }
    return res.json({
      reply: "Sag mir einfach, wenn du einen Termin buchen möchtest 😊"
    });
  }

  if (s.step === "ASK_EMPLOYEE") {
    const emps = await fetch(`${CALENDAR_API}/employees`, { headers: { "x-salon-id": salonId } }).then((r) => r.json());
    const emp = emps.find((e) => e.name.toLowerCase() === txt);
    if (!emp) {
      const didReset = incrementInvalidAttemptAndMaybeReset(s, "ASK_EMPLOYEE");
      if (didReset) return res.json({ reply: resetFlowResponse() });

      return res.json({
        reply: "Ich habe den Namen leider nicht erkannt. Bei wem möchtest du den Termin buchen?",
        buttons: emps.map((e) => ({ title: e.name, payload: e.name }))
      });
    }

    const absence = await fetchEmployeeAbsence(emp.id, salonId);
    if (absence.active) {
      const didReset = incrementInvalidAttemptAndMaybeReset(s, "ASK_EMPLOYEE");
      if (didReset) return res.json({ reply: resetFlowResponse() });

      const availableEmps = [];
      await Promise.all(
        emps.map(async (e) => {
          try {
            const a = await fetchEmployeeAbsence(e.id, salonId);
            if (!a.active) availableEmps.push(e);
          } catch (err) {
            availableEmps.push(e);
          }
        })
      );

      return res.json({
        reply: buildAbsenceText({
          employeeName: emp.name,
          until: absence.until,
          reason: absence.reason
        }),
        buttons: availableEmps.map((e) => ({ title: e.name, payload: e.name }))
      });
    }

   s.employeeId = emp.id;
s._services = await fetch(`${CALENDAR_API}/services`, { headers: { "x-salon-id": salonId } }).then((r) => r.json());
transitionTo(s, "ASK_SERVICE");
return send(res, s, {
  reply: "Welche Leistung möchtest du buchen?",
  buttons: s._services.map((x, i) => ({
    title: `${x.name} (${x.durationM} Min)`,
    payload: String(i + 1)
  }))
});
}

  if (s.step === "ASK_SERVICE") {
    if (s.employeeId) {
      const absenceNow = await fetchEmployeeAbsence(s.employeeId, salonId);
      if (absenceNow.active) {
        const blockedEmployeeId = s.employeeId;
        s.employeeId = null;
        s.reservationId = null;
        transitionTo(s, "ASK_EMPLOYEE");
        const empsList = await fetch(`${CALENDAR_API}/employees`, { headers: { "x-salon-id": salonId } }).then(r => r.json());
        let extra = "";
        if (absenceNow.until) extra += ` (bis ${formatDateDE(absenceNow.until)})`;
        if (absenceNow.reason) extra += `\nGrund der Abwesenheit: ${absenceNow.reason}.`;

        const available = [];
        await Promise.all(
          empsList.map(async (e) => {
            try {
              const a = await fetchEmployeeAbsence(e.id, salonId);
              if (!a.active) available.push(e);
            } catch {
              available.push(e);
            }
          })
        );

        return res.json({
          reply: `Der ausgewählte Mitarbeiter ist inzwischen nicht verfügbar${extra}. Bitte wähle eine andere Person für deinen Termin.`,
          buttons: available.map((e) => ({ title: e.name, payload: e.name }))
        });
      }
    }

    const svc = /^\d+$/.test(msg)
      ? s._services[Number(msg) - 1]
      : s._services.find((x) => x.name.toLowerCase() === txt);
    if (!svc) {
      const didReset = incrementInvalidAttemptAndMaybeReset(s, "ASK_SERVICE");
      if (didReset) return res.json({ reply: resetFlowResponse() });

      return res.json({
        reply: "Ich habe keine passende Leistung erkannt. Welche möchtest du buchen?",
        buttons: s._services.map((x, i) => ({
          title: `${x.name} (${x.durationM} Min)`,
          payload: String(i + 1)
        }))
      });
    }
    s.serviceId = svc.id;
    s.duration = svc.durationM;
    transitionTo(s, "ASK_DATE");
    return res.json({ reply: "An welchem Tag möchtest du kommen?" });
  }

  if (s.step === "ASK_DATE") {

    if (typeof msg === "string" && msg.toLowerCase().includes("ander")) {
      return res.json({
        reply: "Gerne 😊 Welchen anderen Tag möchtest du wählen?"
      });
    }

    if (s.employeeId) {
      const absenceNow = await fetchEmployeeAbsence(s.employeeId, salonId);
      if (absenceNow.active) {
        const blockedEmployeeId = s.employeeId;
        s.employeeId = null;
        s.reservationId = null;
        transitionTo(s, "ASK_EMPLOYEE");
        const empsList = await fetch(`${CALENDAR_API}/employees`, { headers: { "x-salon-id": salonId } }).then(r => r.json());
        let extra = "";
        if (absenceNow.until) extra += ` (bis ${formatDateDE(absenceNow.until)})`;
        if (absenceNow.reason) extra += `\nGrund der Abwesenheit: ${absenceNow.reason}.`;

        const available = [];
        await Promise.all(
          empsList.map(async (e) => {
            try {
              const a = await fetchEmployeeAbsence(e.id, salonId);
              if (!a.active) available.push(e);
            } catch {
              available.push(e);
            }
          })
        );

        return res.json({
          reply: `Der ausgewählte Mitarbeiter ist inzwischen nicht verfügbar${extra}. Bitte wähle eine andere Person für deinen Termin.`,
          buttons: available.map((e) => ({ title: e.name, payload: e.name }))
        });
      }
    }

    // ===== EXPLIZITE HEUTE / NÄCHSTE-WOCHE-ABFRAGE =====
    // Nur auslösen, wenn ein Wochentag genannt wird, der dem heutigen Tag entspricht
    const weekdays = ["sonntag","montag","dienstag","mittwoch","donnerstag","freitag","samstag"];
    const todayIdx = new Date().getDay();
    const todayName = weekdays[todayIdx];

    // ❌ HARTE ABLEHNUNG: "heute", but today is laut KB closed
    if (
      txt === "heute" &&
      KB?.oeffnungszeiten?.zeiten?.[todayName] === "geschlossen"
    ) {
      return res.json({
        reply: "❌ Heute ist der Salon geschlossen. Bitte wähle einen anderen Tag."
      });
    }

    // 🔒 GUARD: nur wenn explizit HEUTE gemeint ist
    if (
      txt.includes(todayName) &&
      (!KB?.oeffnungszeiten?.zeiten?.[todayName] ||
        KB.oeffnungszeiten.zeiten[todayName] === "geschlossen")
    ) {
      return res.json({
        reply: `❌ Am ${todayName.charAt(0).toUpperCase() + todayName.slice(1)} ist der Salon geschlossen. Bitte wähle einen anderen Tag.`
      });
    }

    const ambiguousKeywords = ["übernäch", "uebernaech", "übernächster", "übernächsten", "in zwei wochen"];
    const containsAmbiguous = ambiguousKeywords.some(k => txt.includes(k));
    if (containsAmbiguous) {
      const didReset = incrementInvalidAttemptAndMaybeReset(s, "ASK_DATE");
      if (didReset) return res.json({ reply: resetFlowResponse() });

      return res.json({
        reply: "Das ist nicht eindeutig. Bitte nenne mir zur Sicherheit das genaue Datum (z. B. 24.01.2026)."
      });
    }

    let d;
    const isoMatch = /^\d{4}-\d{2}-\d{2}$/.test(msg.trim());
    if (isoMatch) {
      const candidate = msg.trim();
      const parsed = new Date(candidate + "T00:00:00");
      if (isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== candidate) {
        d = null;
      } else {
        d = candidate;
      }
    } else {
      // NEW: detect ambiguous "today-weekday" signals from parser
      const amb = normalizeDate(msg);
      if (amb === "__AMBIGUOUS_TODAY_WEEKDAY__") {
        s._pendingWeekday = msg.replace("am ", "");
        s.step = "CONFIRM_TODAY_OR_NEXT_WEEK";

        const cap =
          s._pendingWeekday.charAt(0).toUpperCase() +
          s._pendingWeekday.slice(1);

        return res.json({
          reply: `Meintest du heute oder nächsten ${cap}?`,
          buttons: [
            { title: "Heute", payload: "today" },
            { title: "Nächste Woche", payload: "next_week" }
          ]
        });
      }
      d = amb;
    }

    if (!d) {
      const didReset = incrementInvalidAttemptAndMaybeReset(s, "ASK_DATE");
      if (didReset) return res.json({ reply: resetFlowResponse() });
      return res.json({ reply: PROMPTS.NEED_DATE });
    }
// 🔒 SOFORTIGER CLOSED-DAY-CHECK NACH DATUM
try {
  const r = await fetch(
    `${CALENDAR_API}/day-has-availability?date=${d}&employeeId=${s.employeeId}&duration=${s.duration}`,
    { headers: { "x-salon-id": salonId } }
  );
  const data = await r.json();

  if (data?.reason === "CLOSED_DAY") {
    return res.json(handleClosedDay(s, d, data.closedReason ?? null));
  }
} catch (err) {
  // bei Fehler normal weiterlaufen
}
    // 🔒 HARD GUARD: KB-Öffnungszeiten haben Vorrang vor Kalender
    const dayMapKB = {
      0: "sonntag",
      1: "montag",
      2: "dienstag",
      3: "mittwoch",
      4: "donnerstag",
      5: "freitag",
      6: "samstag"
    };

    const dayKeyKB = dayMapKB[new Date(d + "T00:00:00").getDay()];
    const openingKB = KB?.oeffnungszeiten?.zeiten?.[dayKeyKB];

    if (!openingKB || openingKB === "geschlossen") {
      return res.json({
        reply: `❌ Am ${dayKeyKB.charAt(0).toUpperCase() + dayKeyKB.slice(1)} ist der Salon geschlossen. Bitte wähle einen anderen Tag.`
      });
    }

    // 🔒 HEUTE-GUARD: heute nur erlauben, wenn noch ein Startslot möglich ist
    const todayStr = formatDateLocal(new Date());

    if (d === todayStr) {
      const now = new Date();
      const nowMinutes = now.getHours() * 60 + now.getMinutes();
      const roundedNow = Math.ceil(nowMinutes / 15) * 15;

      const [startStrKB, endStrKB] = openingKB.split(/\s*[–—-]\s*/);
      const endM = timeToMinutes(endStrKB);

      // kein Startslot mehr möglich → NICHT nach Uhrzeit fragen
      if (roundedNow + s.duration > endM) {
        return res.json({
          reply: "❌ Für heute sind leider keine Termine mehr möglich. Bitte wähle einen anderen Tag.",
          buttons: [{ title: "Anderen Tag wählen", payload: "anderer tag" }]
        });
      }
    }

    const today = new Date();
    const selected = new Date(d + "T00:00:00");
    const diffDays = Math.round((selected - today) / (1000 * 60 * 60 * 24));


    if (diffDays > 40) {
      return res.json({
        reply: "Termine können maximal 40 Tage im Voraus gebucht werden. Bitte wähle ein früheres Datum."
      });
    }

    try {
      const r = await fetch(`${CALENDAR_API}/day-has-availability?date=${d}&employeeId=${s.employeeId}&duration=${s.duration}`, { headers: { "x-salon-id": salonId } });
      const data = await r.json();

      // ✅ ZENTRALER HARTER GUARD FÜR ASK_DATE
      // Wenn available !== true → KEIN Übergang zu ASK_TIME
      if (!data || data.available !== true) {

        // 1️⃣ Geschlossener Tag
        if (isClosedDayResponse(data)) {
          return res.json(handleClosedDay(s, d, data.closedReason ?? null));
        }

        // 2️⃣ Voll ausgebucht (nur FULLY_BOOKED gilt als ausgebucht)
        if (data?.reason === "FULLY_BOOKED") {
          const nextFree = await findNextFreeDay(d, s.employeeId, s.duration, salonId);

          if (nextFree) {
            return res.json({
              reply: `An diesem Tag sind alle Termine vergeben. Der nächste freie Tag ist ${formatDateGermanLong(nextFree)}.`,
              buttons: [
                { title: formatDateGermanLong(nextFree), payload: nextFree },
                { title: "Anderen Tag wählen", payload: "anderer tag" }
              ]
            });
          }

          return res.json({
            reply: "An diesem Tag sind leider alle Termine vergeben. Bitte wähle einen anderen Tag.",
            buttons: [{ title: "Anderen Tag wählen", payload: "anderer tag" }]
          });
        }

        // 3️⃣ Sonstige Kalenderfehler (z. B. Vergangenheit)
        const mapped = mapCalendarErrorToReply(data);
        if (mapped) {
          return res.json({ reply: mapped });
        }

        // 4️⃣ Fallback: nichts frei → NIE ASK_TIME
        return res.json({
          reply: "An diesem Tag gibt es aktuell keine freien Termine. Bitte wähle einen anderen Tag."
        });
      }

      try {
        const apptsResp = await fetch(`${CALENDAR_API}/appointments`, { headers: { "x-salon-id": salonId } });
        const appts = await apptsResp.json();
        const busy = appts.filter(
          (a) =>
            a.date === d &&
            a.employeeId === s.employeeId &&
            ["RESERVED", "REQUESTED", "CONFIRMED"].includes(a.status)
        );

        const dayMapLocal = {
          0: "sonntag",
          1: "montag",
          2: "dienstag",
          3: "mittwoch",
          4: "donnerstag",
          5: "freitag",
          6: "samstag"
        };
        // use local midnight to avoid timezone weekday shifts
        const dayKeyLocal = dayMapLocal[new Date(d + "T00:00:00").getDay()];
        const openingStrLocal = KB.oeffnungszeiten.zeiten[dayKeyLocal];
        if (openingStrLocal && openingStrLocal !== "geschlossen") {
          const [startStrLocal, endStrLocal] = openingStrLocal.split(/\s*[–—-]\s*/);
          const startM = timeToMinutes(startStrLocal);
          const endM = timeToMinutes(endStrLocal);
          const dur = Number(s.duration);

          const daySlots = [];
          for (let t = startM; t + dur <= endM; t += 15) {
            const overlap = busy.some((a) => {
              const aStart = timeToMinutes(a.startTime);
              const aEnd = timeToMinutes(a.endTime);
              return !(t + dur <= aStart || t >= aEnd);
            });
            if (!overlap) daySlots.push(t);
          }

          if (daySlots.length === 1) {
            const slot = minutesToTime(daySlots[0]);
            s.date = d;
            s._singleSlot = slot;
            s.step = "SINGLE_SLOT_CONFIRM";

            return res.json({
              reply: `An diesem Tag ist nur noch ein Termin um ${slot} Uhr verfügbar. Möchtest du diesen buchen?`,
              buttons: [
                { title: `${slot} Uhr`, payload: slot },
                { title: "Anderen Tag wählen", payload: "anderer tag" }
              ]
            });
          }

          if (daySlots.length === 2 || daySlots.length === 3) {
            const slotsFmt = daySlots.map(minutesToTime);
            s.date = d;
            s._allowedSlots = slotsFmt;
            s.step = "ASK_TIME";
            const buttons = slotsFmt.map((slt) => ({ title: `${slt} Uhr`, payload: slt }));
            buttons.push({ title: "Anderen Tag wählen", payload: "anderer tag" });
            return res.json({
              reply: "An diesem Tag sind folgende Uhrzeiten verfügbar. Welche möchtest du wählen?",
              buttons
            });
          }
        }
      } catch (err) {
      }

    } catch (err) {
      return res.json({ reply: "An diesem Tag sind leider keine Termine mehr verfügbar." });
    }

    // ✅ FALLBACK FÜR OFFENE TAGE MIT >3 FREIEN SLOTS
    // Wenn der Tag grundsätzlich verfügbar ist (available === true),
    // aber kein 1–3-Slot-Sonderfall gegriffen hat,
    // dann IMMER zur Uhrzeit wechseln.
    s.date = d;
    s._allowedSlots = null;
    s._singleSlot = null;
    transitionTo(s, "ASK_TIME");
    return res.json({
      reply: "Alles klar. Welche Uhrzeit passt dir?"
    });
  }

  if (s.step === "SINGLE_SLOT_CONFIRM") {
    if (msg === s._singleSlot) {
      const t = s._singleSlot;
      s.lastRequestedTime = t;

      const r = await fetch(`${CALENDAR_API}/reserve-slot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-salon-id": salonId },
        body: JSON.stringify({
          date: s.date,
          startTime: t,
          employeeId: s.employeeId,
          duration: s.duration,
          sessionId: session_id
        })
      });

      const data = await r.json();

      if (isClosedDayResponse(data)) {
        s._singleSlot = null;
        return res.json(handleClosedDay(s, s.date, data.closedReason ?? null));
      }

      if (!r.ok) {
        s._singleSlot = null;
        s.step = "ASK_DATE";
        return res.json({
          reply: "Der Termin wurde leider gerade vergeben. Bitte wähle einen anderen Tag."
        });
      }

      s.reservationId = data.reservationId;
      s._singleSlot = null;
      s.step = "ASK_NAME";

      return res.json({
        reply: `Perfekt 👍 Dann reserviere ich dir den Termin um ${t}. Wie lautet dein vollständiger Name?`
      });
    }

    if (msg.toLowerCase().includes("ander")) {
      s._singleSlot = null;
      s.step = "ASK_DATE";
      return res.json({
        reply: "Gerne. Welchen anderen Tag möchtest du wählen?"
      });
    }

    return res.json({
      reply: "Möchtest du den vorgeschlagenen Termin buchen oder einen anderen Tag wählen?"
    });
  }

  if (s.step === "ASK_TIME") {
    if (Array.isArray(s._allowedSlots) && s._allowedSlots.length > 0) {
      if (s._allowedSlots.includes(msg)) {
        const t = msg;
        s.lastRequestedTime = t;
        try {
          const r = await fetch(`${CALENDAR_API}/reserve-slot`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-salon-id": salonId },
            body: JSON.stringify({
              date: s.date,
              startTime: t,
              employeeId: s.employeeId,
              duration: s.duration,
              sessionId: session_id
            })
          });
          const data = await r.json();

          if (isClosedDayResponse(data)) {
            s._allowedSlots = null;
            return res.json(handleClosedDay(s, s.date, data.closedReason ?? null));
          }

          if (!r.ok) {
            s._allowedSlots = null;
            s.step = "ASK_DATE";
            return res.json({
              reply: "Der Termin wurde leider gerade vergeben. Bitte wähle einen anderen Tag."
            });
          }
          s.reservationId = data.reservationId;
          s._allowedSlots = null;
          transitionTo(s, "ASK_NAME");
          return res.json({ reply: `Perfekt 👍 Dann reserviere ich dir den Termin um ${t}. Wie lautet dein vollständiger Name?` });
        } catch (err) {
          s._allowedSlots = null;
          s.step = "ASK_DATE";
          return res.json({ reply: "Der Termin konnte nicht reserviert werden. Bitte wähle einen anderen Tag." });
        }
      }

      if (msg.toLowerCase().includes("ander")) {
        s._allowedSlots = null;
        s.step = "ASK_DATE";
        return res.json({
          reply: "Gerne. Welchen anderen Tag möchtest du wählen?"
        });
      }

      const buttons = s._allowedSlots.map(slt => ({ title: `${slt} Uhr`, payload: slt }));
      buttons.push({ title: "Anderen Tag wählen", payload: "anderer tag" });
      return res.json({
        reply: "Bitte wähle eine der angebotenen Uhrzeiten oder wähle einen anderen Tag.",
        buttons
      });
    }

    if (s.employeeId) {
      const absenceNow = await fetchEmployeeAbsence(s.employeeId, salonId);
      if (absenceNow.active) {
        const blockedEmployeeId = s.employeeId;
        s.employeeId = null;
        s.reservationId = null;
        transitionTo(s, "ASK_EMPLOYEE");
        const empsList = await fetch(`${CALENDAR_API}/employees`, { headers: { "x-salon-id": salonId } }).then(r => r.json());
        let extra = "";
        if (absenceNow.until) extra += ` (bis ${formatDateDE(absenceNow.until)})`;
        if (absenceNow.reason) extra += `\nGrund der Abwesenheit: ${absenceNow.reason}.`;

        const available = [];
        await Promise.all(
          empsList.map(async (e) => {
            try {
              const a = await fetchEmployeeAbsence(e.id, salonId);
              if (!a.active) available.push(e);
            } catch {
              available.push(e);
            }
          })
        );

        return res.json({
          reply: `Der ausgewählte Mitarbeiter ist inzwischen nicht verfügbar${extra}. Bitte wähle eine andere Person für deinen Termin.`,
          buttons: available.map((e) => ({ title: e.name, payload: e.name }))
        });
      }
    }

    const t = normalizeTime(msg);
    if (!t) {
      const didReset = incrementInvalidAttemptAndMaybeReset(s, "ASK_TIME");
      if (didReset) return res.json({ reply: resetFlowResponse() });

      return res.json({ reply: PROMPTS.NEED_TIME });
    }

    try {
      const dayMap = {
        0: "sonntag",
        1: "montag",
        2: "dienstag",
        3: "mittwoch",
        4: "donnerstag",
        5: "freitag",
        6: "samstag"
      };
      // use local midnight to avoid timezone weekday shifts
      const dayKey = dayMap[new Date(s.date + "T00:00:00").getDay()];
      const openingStr = KB?.oeffnungszeiten.zeiten?.[dayKey];
      if (!openingStr || openingStr === "geschlossen") {
        const didReset = incrementInvalidAttemptAndMaybeReset(s, "ASK_TIME");
        if (didReset) return res.json({ reply: resetFlowResponse() });

        return res.json({ reply: "Diese Uhrzeit liegt außerhalb unserer Öffnungszeiten. Bitte wähle eine andere Uhrzeit." });
      }
      const [startStr, endStr] = openingStr.split(/\s*[–—-]\s*/);
      const startM = timeToMinutes(startStr);
      const endM = timeToMinutes(endStr);
      const chosenM = timeToMinutes(t);
      if (chosenM < startM || chosenM + s.duration > endM) {
        const didReset = incrementInvalidAttemptAndMaybeReset(s, "ASK_TIME");
        if (didReset) return res.json({ reply: resetFlowResponse() });

        // Minimal, safe text-only refinement (no behavior change)
        const todayStr = formatDateLocal(new Date());
        let replyMsg;

        if (chosenM < startM || chosenM >= endM) {
          replyMsg =
            "Diese Uhrzeit liegt außerhalb unserer Öffnungszeiten. Bitte wähle eine andere Uhrzeit.";
        } else {
          // Behandlung würde über Öffnungszeit hinausgehen

          let hasValidEarlierSlot = false;

          const now = new Date();
          const nowMinutes = now.getHours() * 60 + now.getMinutes();
          const minAllowed =
            s.date === todayStr
              ? Math.ceil(nowMinutes / 15) * 15
              : startM;

          // prüfe, ob es IRGENDEINE frühere Uhrzeit gibt, die realistisch passt
          for (let tt = minAllowed; tt < chosenM; tt += 15) {
            if (tt >= startM && tt + s.duration <= endM) {
              hasValidEarlierSlot = true;
              break;
            }
          }

          if (hasValidEarlierSlot) {
            replyMsg =
              "Diese Uhrzeit ist leider nicht möglich, da die Behandlung über unsere Öffnungszeit hinausgehen würde. Bitte wähle eine frühere Uhrzeit.";
          } else {
            replyMsg =
              "❌ Für heute ist leider keine passende Uhrzeit mehr möglich. Bitte wähle einen anderen Tag.";
          }
        }

        return res.json({ reply: replyMsg });
      }
    } catch (err) {
    }

    let r, data;
    try {
      if (s.employeeId) {
        const absenceNow = await fetchEmployeeAbsence(s.employeeId, salonId);
        if (absenceNow.active) {
          const blockedEmployeeId = s.employeeId;
          s.employeeId = null;
          s.reservationId = null;
          transitionTo(s, "ASK_EMPLOYEE");
          const empsList = await fetch(`${CALENDAR_API}/employees`, { headers: { "x-salon-id": salonId } }).then(r => r.json());
          let extra = "";
          if (absenceNow.until) extra += ` (bis ${formatDateDE(absenceNow.until)})`;
          if (absenceNow.reason) extra += `\nGrund der Abwesenheit: ${absenceNow.reason}.`;

          const available = [];
          await Promise.all(
            empsList.map(async (e) => {
              try {
                const a = await fetchEmployeeAbsence(e.id, salonId);
                if (!a.active) available.push(e);
              } catch {
                available.push(e);
              }
            })
          );

          return res.json({
            reply: `Der ausgewählte Mitarbeiter ist inzwischen nicht verfügbar${extra}. Bitte wähle eine andere Person für deinen Termin.`,
            buttons: available.map((e) => ({ title: e.name, payload: e.name }))
          });
        }
      }

      s.lastRequestedTime = t;

      r = await fetch(`${CALENDAR_API}/reserve-slot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-salon-id": salonId },
        body: JSON.stringify({
          date: s.date,
          startTime: padTime(t),
          employeeId: s.employeeId,
          duration: s.duration,
          sessionId: session_id
        })
      });
      data = await r.json();

      console.log("🧪 DEBUG reserve-slot result", {
        ok: r.ok,
        status: r.status,
        responseBody: data,
        request: {
          date: s.date,
          startTime: padTime(t),
          duration: s.duration,
          employeeId: s.employeeId
        },
        serverNow: new Date().toISOString()
      });
    } catch {
      r = { ok: false };
    }

    if (isClosedDayResponse(data)) {
      s.reservationId = null;
      return res.json(handleClosedDay(s, s.date, data.closedReason ?? null));
    }

    const mappedErrorReply = mapCalendarErrorToReply(data);
    if (mappedErrorReply) {
      return res.json({ reply: mappedErrorReply });
    }

    console.log("🚨 DEBUG fallback triggered", {
      reason: "r.ok === false",
      responseBody: data,
      lastRequestedTime: s.lastRequestedTime
    });

 if (!r.ok) {
  transitionTo(s, "ASK_TIME");

  s.reservationId = null;

  if (!s.lastRequestedTime) {
    return res.json({
      reply: "Bitte wähle eine neue Uhrzeit."
    });
  }

  const nearby = await findNearbySlots(
    s.date,
    s.employeeId,
    s.duration,
    s.lastRequestedTime,
    salonId,
    KB
  );

  if (nearby.length > 0) {
    return res.json({
      reply: "Diese Uhrzeit ist leider nicht verfügbar. Hier sind ein paar passende Alternativen:",
      buttons: nearby.map(x => ({ title: `${x} Uhr`, payload: x }))
    });
  }

  return res.json({
    reply: "❌ Diese Uhrzeit ist leider nicht mehr möglich. Bitte wähle eine spätere Uhrzeit."
  });
}
    s.reservationId = data.reservationId;
    transitionTo(s, "ASK_NAME");
    return res.json({ reply: `Perfekt 👍 Dann reserviere ich dir den Termin um ${padTime(t)}. Wie lautet dein vollständiger Name?` });
  }

  if (s.step === "ASK_NAME") {
    // 🔒 Explizite Uhrzeit-Korrektur nach Reservierung (nur in ASK_NAME erlaubt)
    const correctedTime = normalizeTime(msg);
    if (correctedTime) {
      // bestehende Reservierung verwerfen
      s.reservationId = null;
      s.lastRequestedTime = null;

      transitionTo(s, "ASK_TIME");

      return res.json({
        reply: "Alles klar 👍 Dann ändern wir die Uhrzeit nochmal. Welche Uhrzeit passt dir?"
      });
    }

    s.name = msg;
    transitionTo(s, "ASK_PHONE");
    return res.json({ reply: "Wie lautet deine Telefonnummer?" });
  }

  if (s.step === "ASK_PHONE") {
    s.phone = msg;
    transitionTo(s, "ASK_EMAIL");
    return res.json({ reply: "Wie lautet deine E-Mail-Adresse?" });
  }

  if (s.step === "ASK_EMAIL") {
    if (!isValidEmail(msg)) {
      const didReset = incrementInvalidAttemptAndMaybeReset(s, "ASK_EMAIL");
      if (didReset) return res.json({ reply: resetFlowResponse() });

      return res.json({ reply: "Die E-Mail-Adresse scheint nicht vollständig zu sein. Bitte prüfe sie noch einmal." });
    }

    if (s.employeeId) {
      const absenceNow = await fetchEmployeeAbsence(s.employeeId, salonId);
      if (absenceNow.active) {
        const blockedEmployeeId = s.employeeId;
        s.employeeId = null;
        s.reservationId = null;
        transitionTo(s, "ASK_EMPLOYEE");
        const empsList = await fetch(`${CALENDAR_API}/employees`, { headers: { "x-salon-id": salonId } }).then(r => r.json());
        let extra = "";
        if (absenceNow.until) extra += ` (bis ${formatDateDE(absenceNow.until)})`;
        if (absenceNow.reason) extra += `\nGrund der Abwesenheit: ${absenceNow.reason}.`;

        const available = [];
        await Promise.all(
          empsList.map(async (e) => {
            try {
              const a = await fetchEmployeeAbsence(e.id, salonId);
              if (!a.active) available.push(e);
            } catch {
              available.push(e);
            }
          })
        );

        return res.json({
          reply: `Der ausgewählte Mitarbeiter ist inzwischen nicht verfügbar${extra}. Bitte wähle eine andere Person für deinen Termin.`,
          buttons: available.map((e) => ({ title: e.name, payload: e.name }))
        });
      }
    }

    const r = await fetch(`${CALENDAR_API}/create-request`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-salon-id": salonId },
      body: JSON.stringify({
        reservationId: s.reservationId,
        sessionId: session_id,
        customerName: s.name,
        customerPhone: s.phone,
        customerEmail: msg,
        serviceId: s.serviceId
      })
    });

    const data = await r.json();

    if (isClosedDayResponse(data)) {
      s.reservationId = null;
      return res.json(handleClosedDay(s, s.date, data.closedReason ?? null));
    }

    if (!r.ok) {
      s.reservationId = null;

      if (!s.lastRequestedTime) {
        return res.json({
          reply: "Bitte wähle eine neue Uhrzeit."
        });
      }

      const nearby = await findNearbySlots(s.date, s.employeeId, s.duration, s.lastRequestedTime, salonId, KB);

      if (nearby.length > 0) {
        transitionTo(s, "ASK_TIME");
        return res.json({
          reply:
            "Der Termin wurde leider zwischenzeitlich anderweitig vergeben. Hier sind ein paar passende Alternativen:",
          buttons: nearby.map(t => ({ title: `${t} Uhr`, payload: t }))
        });
      }

      transitionTo(s, "ASK_TIME");
      return res.json({
        reply:
          "Der Termin wurde leider zwischenzeitlich vergeben. Möchtest du eine andere Uhrzeit auswählen?"
      });
    }

    transitionTo(s, "INTRO");
    s.readyForNextBooking = true;
    return res.json({
      reply:
        "Danke dir 😊 Deine Terminanfrage ist eingegangen. Die Terminanfrage wird vom Salon final bestätigt. Wir melden uns zeitnah bei dir."
    });
  }

 if (IN_FLOW) {
  return res.json(
    attachBackButtonIfInFlow(
      { reply: promptForStep(s) },
      s
    )
  );
}

return res.json({ reply: "Sag mir einfach, wenn du einen Termin buchen möchtest 😊" });
}); // ← DAS hat gefehlt: Ende von app.post("/api/chat")

// Fallback für unbekannte Routen → immer JSON statt HTML
app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

/* ======================
   START SERVER
====================== */
app.listen(PORT, () =>
  console.log(`🤖 Bot läuft auf http://localhost:${PORT}`)
);
