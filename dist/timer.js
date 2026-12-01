const byId = id => document.getElementById(id);
const minute = 60_000;
const reminderInterval = 45 * minute;
const maxMinutes = 99 * 60 + 59;
const preferenceKey = 'stilltime.preferences';
const sessionKey = 'stilltime.active-session';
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
};

let session = readStored('sessionStorage', sessionKey);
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
const presets = [...sessionForm.querySelectorAll('[data-minutes]')];
const sessionDetails = byId('session-details');
const breakButton = byId('break-button');
const endButton = byId('end-button');
const newButton = byId('new-button');
const themeButton = byId('theme-toggle');
const themeColor = document.querySelector('meta[name="theme-color"]');
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
const soundButton = byId('sound');
const fullscreenButton = byId('fullscreen');
const reminder = byId('reminder');
const reminderText = byId('reminder-text');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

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

function renderTotal(id, seconds) {
  const [hours, minutes, remainder] = timeParts(seconds);
  const total = byId(id);
  setText(total, hours ? hours + ':' + pad(minutes) + ':' + pad(remainder) : minutes + ':' + pad(remainder));
  const label = readableTime(seconds);
  if (total.getAttribute('aria-label') !== label) total.setAttribute('aria-label', label);
}

function renderSession(at, animate = false) {
  const duration = session.deadline - session.startedAt;
  const focusThrough = session.onBreak ? session.phaseStartedAt : at;
  const focusTime = focusThrough - session.startedAt - session.breakTime;
  const breakTime = session.breakTime + at - focusThrough;
  const remaining = Math.max(0, duration - focusTime);
  const focusSeconds = Math.floor(focusTime / 1000);
  const breakSeconds = Math.floor(breakTime / 1000);

  renderClock(Math.ceil(remaining / 1000), animate);
  progress.style.setProperty('--remaining', (100 * remaining / duration) + '%');
  renderTotal('focus-total', focusSeconds);
  renderTotal('break-total', breakSeconds);
  renderTotal('elapsed-total', focusSeconds + breakSeconds);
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

  reminder.hidden = !active || !session.reminderVisible;
  setText(reminderText, reminder.hidden ? '' : 'Time to stretch and drink some water.');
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
  renderSession(at);
  const focusWasOnControls = sessionDetails.contains(document.activeElement);
  renderControls();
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
  const focusIntervals = Math.floor((at - session.phaseStartedAt) / reminderInterval);
  if (!session.onBreak && focusIntervals > session.remindersShown) {
    session.remindersShown = focusIntervals;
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
  };
  if (preferences.sound) prepareAudio();
  storeSession();
  renderControls();
  refreshId = window.setInterval(updateCountdown, 125);
  updateCountdown();
  breakButton.focus();
}

function toggleBreak() {
  if (!session || session.endedAt !== null) return;
  const at = sessionTime();
  if (at === focusDeadline()) {
    finishSession(at, true);
    return;
  }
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
fullscreenButton.disabled = !document.fullscreenEnabled;
if (fullscreenButton.disabled) labelButton(fullscreenButton, 'Fullscreen unavailable');
fullscreenButton.addEventListener('click', toggleFullscreen);
document.addEventListener('fullscreenchange', renderFullscreen);
document.addEventListener('visibilitychange', updateCountdown);
document.addEventListener('keydown', event => {
  if (event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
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
renderControls();
if (!session) {
  setDuration(preferences.minutes);
} else if (session.endedAt !== null) {
  renderSession(session.endedAt);
} else {
  updateCountdown();
  if (session.endedAt === null) refreshId = window.setInterval(updateCountdown, 125);
}
