const byId = id => document.getElementById(id);
const minute = 60_000;
const reminderInterval = 45 * minute;
const maxMinutes = 99 * 60 + 59;
const preferenceKey = 'stilltime.preferences';
const sessionKey = 'stilltime.active-session';
const historyKey = 'stilltime.history';
const historyLimit = 30;
const nudgeOptions = [0, 5, 10, 15];
const baseTitle = 'Stilltime Focus Timer';

function readStored(storageName, key) {
  try {
    return JSON.parse(window[storageName].getItem(key));
  } catch {
    return null;
  }
}

function writeStored(storageName, key, value) {
  try {
    if (value === null) window[storageName].removeItem(key);
    else window[storageName].setItem(key, JSON.stringify(value));
  } catch {
    // The clock can run in memory when browser storage is unavailable.
  }
}

function validMinutes(value) {
  return Number.isInteger(value) && value > 0 && value <= maxMinutes;
}

const stored = readStored('localStorage', preferenceKey);
const previous = readStored('localStorage', 'stilltime.settings');
const preferences = {
  minutes: validMinutes(stored?.minutes) ? stored.minutes : 120,
  sound: (stored?.sound ?? previous?.sound) === true,
  theme: stored?.theme === 'light' || stored?.theme === 'dark' ? stored.theme : null,
  keepAwake: stored?.keepAwake === true,
  breakNudge: nudgeOptions.includes(stored?.breakNudge) ? stored.breakNudge : 0,
};

let session = readStored('sessionStorage', sessionKey);
if (session && !Array.isArray(session.segments)) {
  const earlier = session.phaseStartedAt - session.startedAt;
  session.segments = earlier > 0 ? [{ kind: 'earlier', duration: earlier }] : [];
}
let recentSessions = [];
let wakeLock;
let wakeRequestPending = false;
let refreshId;
let audio;
let lastClockSeconds;

const clock = byId('clock');
const digits = [...clock.querySelectorAll('.digit')];
const heading = byId('session-title');
const progress = byId('progress-value');
const sessionForm = byId('session-form');
const hoursInput = byId('duration-hours');
const minutesInput = byId('duration-minutes');
const nudgeSelect = byId('break-nudge');
const presets = [...sessionForm.querySelectorAll('[data-minutes]')];
const sessionDetails = byId('session-details');
const breakButton = byId('break-button');
const endButton = byId('end-button');
const newButton = byId('new-button');
const wakeButton = byId('wake-toggle');
const wakeFeedback = byId('wake-feedback');
const themeButton = byId('theme-toggle');
const themeColor = document.querySelector('meta[name="theme-color"]');
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
const soundButton = byId('sound');
const fullscreenButton = byId('fullscreen');
const reminder = byId('reminder');
const reminderText = byId('reminder-text');
const reminderIcon = byId('reminder-icon');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const historyDialog = byId('history-dialog');
const historyDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const segmentNames = { focus: 'Focus', break: 'Break', earlier: 'Earlier activity' };

function storeSession() {
  writeStored('sessionStorage', sessionKey, session);
}

function setIcon(button, icon) {
  button.querySelector('use').setAttribute('href', '#' + icon);
}

function labelButton(button, label) {
  button.setAttribute('aria-label', label);
  button.title = label;
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function paintDigit(digit, next, animate) {
  const upper = digit.querySelector('.upper');
  const lower = digit.querySelector('.lower');
  const previousDigit = upper.dataset.digit;
  if (previousDigit === next) return;

  digit.querySelectorAll('.old-upper, .new-lower').forEach(flap => flap.remove());
  upper.dataset.digit = next;
  lower.dataset.digit = next;
  if (!animate || reduceMotion.matches || document.hidden) return;

  const oldUpper = upper.cloneNode();
  const newLower = lower.cloneNode();
  oldUpper.dataset.digit = previousDigit;
  lower.dataset.digit = previousDigit;
  oldUpper.classList.add('old-upper');
  newLower.classList.add('new-lower');
  digit.append(oldUpper, newLower);
  window.setTimeout(() => {
    if (newLower.isConnected) lower.dataset.digit = next;
    oldUpper.remove();
    newLower.remove();
  }, 500);
}

function timeParts(seconds) {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
}

function readableTime(seconds) {
  return timeParts(seconds).map((amount, index) => {
    const unit = ['hour', 'minute', 'second'][index];
    return amount + ' ' + unit + (amount === 1 ? '' : 's');
  }).join(', ');
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function renderClock(seconds, animate = false) {
  if (lastClockSeconds === seconds) return;
  lastClockSeconds = seconds;
  const parts = timeParts(seconds).map(pad);
  const numbers = parts.join('');
  digits.forEach((digit, index) => paintDigit(digit, numbers[index], animate));
  clock.setAttribute('aria-label', readableTime(seconds));
  document.title = session && session.endedAt === null ? parts.join(':') + ' | Stilltime' : baseTitle;
}

function formatDuration(seconds) {
  const [hours, minutes, remainder] = timeParts(seconds);
  return hours ? hours + ':' + pad(minutes) + ':' + pad(remainder) : minutes + ':' + pad(remainder);
}

function renderTotal(id, seconds) {
  const total = byId(id);
  setText(total, formatDuration(seconds));
  const label = readableTime(seconds);
  if (total.getAttribute('aria-label') !== label) total.setAttribute('aria-label', label);
}

function sessionTimes(at) {
  const focusThrough = session.onBreak ? session.phaseStartedAt : at;
  return {
    focusTime: focusThrough - session.startedAt - session.breakTime,
    breakTime: session.breakTime + at - focusThrough,
  };
}

function renderSession(at, animate = false) {
  const duration = session.deadline - session.startedAt;
  const { focusTime, breakTime } = sessionTimes(at);
  const remaining = Math.max(0, duration - focusTime);
  const focusSeconds = Math.floor(focusTime / 1000);
  const breakSeconds = Math.floor(breakTime / 1000);

  renderClock(Math.ceil(remaining / 1000), animate);
  progress.style.setProperty('--remaining', (100 * remaining / duration) + '%');
  renderTotal('focus-total', focusSeconds);
  renderTotal('break-total', breakSeconds);
  renderTotal('elapsed-total', focusSeconds + breakSeconds);
}

function currentSegment(at) {
  return { kind: session.onBreak ? 'break' : 'focus', duration: at - session.phaseStartedAt };
}

function renderTimeline() {
  const timeline = byId('timeline');
  const segments = [...session.segments, currentSegment(session.endedAt)].filter(segment => segment.duration > 0);
  timeline.hidden = segments.length === 0;
  timeline.open = false;
  byId('timeline-chart').hidden = timeline.hidden;
  byId('timeline-earlier').hidden = !segments.some(segment => segment.kind === 'earlier');

  const bars = [];
  const entries = [];
  for (const { kind, duration } of segments) {
    const seconds = Math.floor(duration / 1000);
    const label = segmentNames[kind] + ', ' + (seconds ? formatDuration(seconds) : 'under 1 second');
    const bar = document.createElement('span');
    bar.dataset.kind = kind;
    bar.style.flexGrow = duration;
    bar.title = label;
    bars.push(bar);
    const entry = document.createElement('li');
    entry.textContent = label;
    entries.push(entry);
  }
  byId('timeline-track').replaceChildren(...bars);
  byId('timeline-list').replaceChildren(...entries);
}

function loadHistory() {
  const saved = readStored('localStorage', historyKey);
  if (!Array.isArray(saved)) return recentSessions;
  const entries = new Map(recentSessions.map(entry => [entry.id, entry]));
  for (const entry of saved) entries.set(entry.id, entry);
  return [...entries.values()].sort((first, second) => second.endedAt - first.endedAt).slice(0, historyLimit);
}

function recordHistory(at) {
  if (at <= session.startedAt) return;
  const { focusTime, breakTime } = sessionTimes(at);
  const entry = {
    id: session.startedAt + '-' + at,
    endedAt: at,
    focusTime,
    breakTime,
  };
  recentSessions = [entry, ...loadHistory().filter(item => item.id !== entry.id)].slice(0, historyLimit);
  writeStored('localStorage', historyKey, recentSessions);
  if (historyDialog.open) renderHistory();
}

function renderHistory() {
  const entries = loadHistory();
  byId('history-empty').hidden = entries.length > 0;
  byId('history-table').hidden = entries.length === 0;
  byId('history-rows').replaceChildren(...entries.map(({ endedAt, focusTime, breakTime }) => {
    const row = document.createElement('tr');
    const date = document.createElement('time');
    date.dateTime = new Date(endedAt).toISOString();
    date.textContent = historyDate.format(endedAt);
    row.insertCell().append(date);
    for (const duration of [focusTime, breakTime]) {
      const seconds = Math.floor(duration / 1000);
      const cell = row.insertCell();
      cell.textContent = formatDuration(seconds);
      cell.setAttribute('aria-label', readableTime(seconds));
    }
    return row;
  }));
}

function renderControls() {
  const active = session !== null && session.endedAt === null;
  const onBreak = active && session.onBreak;
  const text = active ? (onBreak ? 'On a break' : 'Focus in progress') : (session ? 'Session summary' : 'Set your session');
  setText(heading, text);
  sessionForm.hidden = session !== null;
  sessionDetails.hidden = session === null;
  breakButton.hidden = !active;
  endButton.hidden = !active;
  newButton.hidden = !session || active;
  setText(breakButton.querySelector('span'), onBreak ? 'Break over' : 'Take a break');
  setIcon(breakButton, onBreak ? 'play' : 'cup');
  if (!session || active) {
    byId('timeline').hidden = true;
    byId('timeline-chart').hidden = true;
  }

  reminder.hidden = !active || !session.reminderVisible;
  const message = onBreak
    ? 'Your ' + session.breakNudge + '-minute break nudge. Ready to focus again?'
    : 'Time to stretch and drink some water.';
  setIcon(reminderIcon, onBreak ? 'cup' : 'water');
  setText(reminderText, reminder.hidden ? '' : message);
}

function focusDeadline() {
  return session.onBreak ? Infinity : session.deadline + session.breakTime;
}

function sessionTime() {
  return Math.min(focusDeadline(), Math.max(session.phaseStartedAt, Date.now()));
}

function finishSession(at, notify = false) {
  session.endedAt = at;
  session.reminderVisible = false;
  window.clearInterval(refreshId);
  storeSession();
  recordHistory(at);
  renderSession(at);
  const focusWasOnControls = sessionDetails.contains(document.activeElement);
  renderControls();
  renderTimeline();
  updateWakeLock();
  if (focusWasOnControls) heading.focus();
  if (notify) playChime();
  document.title = baseTitle;
}

function updateCountdown() {
  if (!session || session.endedAt !== null) return;
  const at = sessionTime();
  if (at === focusDeadline()) {
    finishSession(at, true);
    return;
  }

  renderSession(at, true);
  const phaseElapsed = at - session.phaseStartedAt;
  const due = session.onBreak
    ? Number(session.breakNudge > 0 && phaseElapsed >= session.breakNudge * minute)
    : Math.floor(phaseElapsed / reminderInterval);
  if (due > session.remindersShown) {
    session.remindersShown = due;
    session.reminderVisible = true;
    storeSession();
    renderControls();
    playChime();
  }
}

function setDuration(minutes) {
  hoursInput.value = Math.floor(minutes / 60);
  minutesInput.value = minutes % 60;
  renderDuration();
}

function enteredDuration() {
  return hoursInput.valueAsNumber * 60 + minutesInput.valueAsNumber;
}

function renderDuration() {
  const minutes = enteredDuration();
  minutesInput.setCustomValidity(minutes === 0 ? 'Choose at least one minute.' : '');
  presets.forEach(button => {
    button.setAttribute('aria-pressed', String(Number(button.dataset.minutes) === minutes));
  });
  const validInputs = hoursInput.validity.valid && minutesInput.validity.valid;
  renderClock(validInputs ? minutes * 60 : 0);
  progress.style.setProperty('--remaining', '100%');
}

function startSession(event) {
  event.preventDefault();
  if (session || !validMinutes(enteredDuration())) return;
  const now = Date.now();
  preferences.minutes = enteredDuration();
  writeStored('localStorage', preferenceKey, preferences);
  session = {
    startedAt: now,
    deadline: now + preferences.minutes * minute,
    phaseStartedAt: now,
    endedAt: null,
    breakTime: 0,
    onBreak: false,
    remindersShown: 0,
    reminderVisible: false,
    breakNudge: preferences.breakNudge,
    segments: [],
  };
  if (preferences.sound) prepareAudio();
  storeSession();
  renderControls();
  refreshId = window.setInterval(updateCountdown, 125);
  updateCountdown();
  updateWakeLock();
  breakButton.focus();
}

function toggleBreak() {
  if (!session || session.endedAt !== null) return;
  const at = sessionTime();
  if (at === focusDeadline()) {
    finishSession(at, true);
    return;
  }
  const segment = currentSegment(at);
  if (segment.duration > 0) session.segments.push(segment);
  if (session.onBreak) session.breakTime += at - session.phaseStartedAt;
  session.onBreak = !session.onBreak;
  session.phaseStartedAt = at;
  session.remindersShown = 0;
  session.reminderVisible = false;
  storeSession();
  renderSession(at);
  renderControls();
}

function prepareAudio() {
  const AudioEngine = window.AudioContext || window.webkitAudioContext;
  if (!AudioEngine) return;
  try {
    audio ??= new AudioEngine();
    if (audio.state === 'suspended') audio.resume().catch(() => {});
  } catch {
    // Screen reminders remain available without an audio context.
  }
}

function playChime() {
  if (!preferences.sound || audio?.state !== 'running') return;
  [523.25, 659.25, 783.99].forEach((frequency, index) => {
    const time = audio.currentTime + index * 0.13;
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    tone.frequency.value = frequency;
    volume.gain.setValueAtTime(0.001, time);
    volume.gain.exponentialRampToValueAtTime(0.11, time + 0.025);
    volume.gain.exponentialRampToValueAtTime(0.001, time + 0.38);
    tone.connect(volume).connect(audio.destination);
    tone.start(time);
    tone.stop(time + 0.4);
  });
}

function isDarkMode() {
  return (preferences.theme ?? (systemTheme.matches ? 'dark' : 'light')) === 'dark';
}

function renderTheme() {
  const dark = isDarkMode();
  themeButton.setAttribute('aria-pressed', String(dark));
  themeButton.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
  setIcon(themeButton, dark ? 'sun' : 'moon');
  themeColor.content = getComputedStyle(document.body).backgroundColor;
}

function renderSound() {
  soundButton.setAttribute('aria-pressed', String(preferences.sound));
  soundButton.title = preferences.sound ? 'Mute reminder and completion sounds' : 'Enable reminder and completion sounds';
  setIcon(soundButton, preferences.sound ? 'sound-on' : 'sound-off');
}

function wantsWakeLock() {
  return preferences.keepAwake && session?.endedAt === null && !document.hidden;
}

function renderWakeButton() {
  wakeButton.setAttribute('aria-pressed', String(preferences.keepAwake && !wakeButton.disabled));
  wakeButton.title = wakeButton.disabled ? 'Keep screen awake is unavailable in this browser'
    : wakeLock && !wakeLock.released ? 'Screen is being kept awake'
    : preferences.keepAwake ? 'Keep screen awake is enabled for active sessions' : 'Keep screen awake';
}

async function updateWakeLock() {
  if (wakeButton.disabled) return;
  if (!wantsWakeLock()) {
    const previousLock = wakeLock;
    wakeLock = undefined;
    wakeFeedback.hidden = true;
    if (previousLock && !previousLock.released) await previousLock.release().catch(() => {});
    renderWakeButton();
    return;
  }
  if ((wakeLock && !wakeLock.released) || wakeRequestPending) return;

  wakeRequestPending = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!wantsWakeLock()) {
      await lock.release();
      return;
    }
    wakeLock = lock;
    wakeFeedback.hidden = true;
    lock.addEventListener('release', () => {
      if (wakeLock === lock) wakeLock = undefined;
      renderWakeButton();
    }, { once: true });
  } catch {
    if (wantsWakeLock()) {
      wakeFeedback.hidden = false;
      setText(wakeFeedback, 'Your browser couldn’t keep the screen awake.');
    }
  } finally {
    wakeRequestPending = false;
    renderWakeButton();
  }
}

async function toggleFullscreen() {
  if (!document.fullscreenEnabled) return;
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    fullscreenButton.title = 'Fullscreen is unavailable here';
  }
}

function renderFullscreen() {
  const expanded = Boolean(document.fullscreenElement);
  labelButton(fullscreenButton, expanded ? 'Exit fullscreen' : 'Enter fullscreen');
  setIcon(fullscreenButton, expanded ? 'shrink' : 'expand');
}

presets.forEach(button => button.addEventListener('click', () => setDuration(Number(button.dataset.minutes))));
sessionForm.addEventListener('input', renderDuration);
sessionForm.addEventListener('submit', startSession);
nudgeSelect.value = preferences.breakNudge;
nudgeSelect.addEventListener('change', () => {
  preferences.breakNudge = Number(nudgeSelect.value);
  writeStored('localStorage', preferenceKey, preferences);
});
breakButton.addEventListener('click', toggleBreak);
endButton.addEventListener('click', () => {
  if (session?.endedAt === null) {
    const at = sessionTime();
    finishSession(at, at === focusDeadline());
  }
});
newButton.addEventListener('click', () => {
  session = null;
  storeSession();
  setDuration(preferences.minutes);
  renderControls();
  byId('start-button').focus();
});
byId('dismiss-reminder').addEventListener('click', () => {
  session.reminderVisible = false;
  storeSession();
  renderControls();
  breakButton.focus();
});
themeButton.addEventListener('click', () => {
  preferences.theme = isDarkMode() ? 'light' : 'dark';
  document.documentElement.dataset.theme = preferences.theme;
  renderTheme();
  writeStored('localStorage', preferenceKey, preferences);
});
systemTheme.addEventListener('change', renderTheme);
soundButton.addEventListener('click', () => {
  preferences.sound = !preferences.sound;
  if (preferences.sound) prepareAudio();
  renderSound();
  writeStored('localStorage', preferenceKey, preferences);
});
wakeButton.disabled = !navigator.wakeLock;
wakeButton.addEventListener('click', () => {
  preferences.keepAwake = !preferences.keepAwake;
  writeStored('localStorage', preferenceKey, preferences);
  renderWakeButton();
  updateWakeLock();
});
byId('open-history').addEventListener('click', () => {
  renderHistory();
  historyDialog.showModal();
});
byId('close-history').addEventListener('click', () => historyDialog.close());
fullscreenButton.disabled = !document.fullscreenEnabled;
if (fullscreenButton.disabled) labelButton(fullscreenButton, 'Fullscreen unavailable');
fullscreenButton.addEventListener('click', toggleFullscreen);
document.addEventListener('fullscreenchange', renderFullscreen);
document.addEventListener('visibilitychange', () => {
  updateCountdown();
  updateWakeLock();
});
document.addEventListener('keydown', event => {
  if (historyDialog.open || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.target.closest('input, textarea, select, [contenteditable]')) return;
  if (event.code === 'Space' && !event.target.closest('button')) {
    if (session && session.endedAt !== null) return;
    event.preventDefault();
    if (session) toggleBreak();
    else sessionForm.requestSubmit();
  }
  if (event.key.toLowerCase() === 'f') {
    event.preventDefault();
    toggleFullscreen();
  }
});

renderTheme();
renderSound();
renderWakeButton();
renderControls();
if (!session) {
  setDuration(preferences.minutes);
} else if (session.endedAt !== null) {
  renderSession(session.endedAt);
  renderTimeline();
} else {
  updateCountdown();
  if (session.endedAt === null) {
    refreshId = window.setInterval(updateCountdown, 125);
    updateWakeLock();
  }
}
