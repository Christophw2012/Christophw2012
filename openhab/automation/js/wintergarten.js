// /openhab/conf/automation/js/wintergarten.js

// ==== OH5-safe imports ====
const openhab = require('openhab');
const { rules, triggers, items, time, actions, cache } = openhab;
// persistence might not be exported depending on helper version
const persistence = openhab.persistence ? openhab.persistence : null;
const cacheStore = cache.shared;

// ==== Java types ====
const SLF4J = Java.type('org.slf4j.LoggerFactory');
const Long = Java.type('java.lang.Long');

// ==== Logger shim ====
const _LOGGER = SLF4J.getLogger('automation.wintergarten');
const log = {
    info: (m) => _LOGGER.info(String(m)),
    debug: (m) => _LOGGER.debug(String(m)),
    warn: (m) => _LOGGER.warn(String(m)),
    error: (m) => _LOGGER.error(String(m)),
};

// ==== Timer-Cache – verwaiste Timer bei Script-Reload bereinigen ====
const CACHE_PREFIX = 'wintergarten.timer.';
const TIMER_KEYS = ['morningOn', 'morningOff', 'eveningOn', 'eveningOff', 'luxMorning', 'presenceOff', 'overrideEnd', 'christmasOn', 'christmasOff'];

TIMER_KEYS.forEach(key => {
    const t = cacheStore.get(CACHE_PREFIX + key);
    if (t) { try { t.cancel(); } catch (_) {} }
    cacheStore.remove(CACHE_PREFIX + key);
});
log.info('🧹 Wintergarten: Verwaiste Timer aus Cache bereinigt');

// ==== CONFIG ====
const TELEGRAM_UID = 'telegram:telegramBot:6a2c5ba788';
const TELEGRAM_CHAT_ID = '6095943485';

const LUX_ON = 120;
const LUX_OFF = 220;
const PHONE_OFF_DELAY_MIN = 5; // Verzögerung für das Ausschalten bei Präsenzverlust
const MAX_CLOUD_ADJ_MIN = 15;

// ==== Item IDs ====
const I = {
    AUTO: 'WG_Auto',
    AWAY: 'WG_Away',
    OVERRIDE: 'WG_ManualOverride',
    // Präsenz-Erkennung schaltbar (ON = aktiv, OFF = pausiert)
    PRESENCE: 'WG_PresenceEnabled',
    OUTLET: 'eg_dose_wintergarten',
    BRIGITTE: 'BrigitteHandy_Online',
    CHRISTOPH: 'Christoph_mobil_online',
    CLOUD: 'Wetterinformationen_Bewlkung', // 0..100
    SUNRISE: 'SunriseTime',             // DateTime
    SUNSET: 'SunsetTime',               // DateTime
    LUX: 'WG_LuxInside',                 // Number:Illuminance (echter LUMI/Aqara Sensor)
    LUX_LAST_SEEN: 'WG_LuxSensor_LastSeen', // DateTime, Fallback-Erkennung für Synthetic Lux
    // Weihnachtsmodus: Override über normale Präsenz-/Lichtlogik
    CHRISTMAS: 'WG_Weihnachten',
    CHRISTMAS_LIGHT: 'WG_Weihnachtslicht'
};

// ==== Weihnachtsmodus (1. Advent bis 06.01.) ====
const LocalDate = Java.type('java.time.LocalDate');
const DayOfWeek = Java.type('java.time.DayOfWeek');

function firstAdvent(year) {
    for (let day = 27; day <= 30; day++) {
        const candidate = LocalDate.of(year, 11, day);
        if (candidate.getDayOfWeek() === DayOfWeek.SUNDAY) return candidate;
    }
    for (let day = 1; day <= 3; day++) {
        const candidate = LocalDate.of(year, 12, day);
        if (candidate.getDayOfWeek() === DayOfWeek.SUNDAY) return candidate;
    }
    throw new Error('Konnte 1. Advent fuer Jahr ' + year + ' nicht berechnen');
}

function isChristmasSeason(nowZ) {
    const today = nowZ.toLocalDate();
    const thisYear = nowZ.year();
    // Im Januar endet die laufende Saison am 06.01. dieses Jahres;
    // sonst am 06.01. des Folgejahres (Start: 1. Advent).
    const inJanuary = today.getMonthValue() === 1;
    const seasonStart = firstAdvent(inJanuary ? thisYear - 1 : thisYear);
    const seasonEnd = inJanuary
        ? LocalDate.of(thisYear, 1, 6)
        : LocalDate.of(thisYear + 1, 1, 6);
    return !today.isBefore(seasonStart) && !today.isAfter(seasonEnd);
}

/** Klarer Override: WG_Weihnachten ON und Saison aktiv */
function isChristmasOverride(nowZ) {
    nowZ = nowZ || time.ZonedDateTime.now();
    try {
        return bool(I.CHRISTMAS) && isChristmasSeason(nowZ);
    } catch (_) {
        return false;
    }
}

// Ab wann gilt der echte Lux-Sensor als "ausgefallen" und die Synthetic-Lux-Berechnung greift als Fallback
const LUX_SENSOR_STALE_MIN = 30;

// ==== Globals ====
let tPresenceOff = null;
let tEveningOn = null;
let tMorningOff = null;
let tEveningOff = null;
let tOverrideEnd = null;
let tLuxMorning = null;   // repeats until 07:30 to turn off by lux
let suppressOverride = false;
let tMorningOn = null;    // 05:50-Einschalt-Timer
let tChristmasOn = null;  // Weihnachtslicht EIN zu Sonnenuntergang
let tChristmasOff = null; // Weihnachtslicht AUS zu Sonnenaufgang

// ==== Small helpers ====
function postUpd(name, value) {
    try { return items.getItem(name).postUpdate(value); } catch (e) {
        try { if (openhab.events) openhab.events.postUpdate(name, value); } catch (_) { }
    }
}
function sendCmd(name, value) {
    try { return items.getItem(name).sendCommand(value); } catch (e) {
        try { if (openhab.events) openhab.events.sendCommand(name, value); } catch (_) { }
    }
}
// ZonedDateTime doesn’t have plusMillis() → helper
function fromNowMs(ms) {
    const n = Math.max(0, Math.floor(ms));
    return time.ZonedDateTime.now().plusNanos(n * 1_000_000);
}

// ==== Helpers ====
function SYS_START_TRIGGER() {
    if (typeof triggers.SystemStartLevelTrigger === 'function') return triggers.SystemStartLevelTrigger(100);
    if (typeof triggers.SystemStartlevelTrigger === 'function') return triggers.SystemStartlevelTrigger(100);
    if (typeof triggers.SystemStartupTrigger === 'function') return triggers.SystemStartupTrigger();
    return triggers.GenericCronTrigger('0 2 0 * * ?'); // fallback
}

function tg() {
    const a = actions.get('telegram', TELEGRAM_UID);
    if (!a) log.error('Telegram action is NULL – check TELEGRAM_UID/Thing/binding');
    return a;
}
function sendTg(msg) {
    const a = tg();
    if (!a) return;
    try { a.sendTelegram(String(msg)); log.debug(`📤 Telegram: ${msg}`); }
    catch (e) { log.warn(`⚠️ Telegram send failed: ${e}`); }
}

function bool(itemName) {
    return items.getItem(itemName).state.toString() === 'ON';
}
// Präsenz-Enable sicher lesen; fehlt das Item, gilt es als aktiviert
function isPresenceEnabled() {
    try {
        return items.getItem(I.PRESENCE).state.toString() === 'ON';
    } catch (_) {
        return true;
    }
}
/** Präsenz wirkt nur außerhalb des Weihnachts-Overrides */
function isPresenceActive() {
    if (isChristmasOverride()) return false;
    return isPresenceEnabled();
}
function cancelPresenceOffTimer(reason) {
    if (tPresenceOff) {
        cancelTimer(tPresenceOff, 'presenceOff');
        tPresenceOff = null;
        if (reason) log.info(`Wintergarten ⏸ Presence-Off-Timer abgebrochen (${reason}).`);
    }
}
function updateChristmasLight(reason) {
    const nowZ = time.ZonedDateTime.now();
    let lightItem;
    try {
        lightItem = items.getItem(I.CHRISTMAS_LIGHT);
    } catch (_) {
        log.warn(`Wintergarten Weihnachten: Item fehlt: ${I.CHRISTMAS_LIGHT}`);
        return;
    }
    if (!isChristmasOverride(nowZ)) {
        if (bool(I.CHRISTMAS_LIGHT)) {
            sendCmd(I.CHRISTMAS_LIGHT, 'OFF');
            log.info(`Wintergarten Weihnachten: AUS (${reason}, Override inaktiv)`);
        }
        return;
    }
    let sr, ss;
    try {
        ({ sr, ss } = getSunTimes());
    } catch (e) {
        log.warn(`Wintergarten Weihnachten: Astro-Zeiten fehlen (${reason}): ${e}`);
        return;
    }
    const wantsOn = nowZ.isBefore(sr) || !nowZ.isBefore(ss);
    if (wantsOn && !bool(I.CHRISTMAS_LIGHT)) {
        sendCmd(I.CHRISTMAS_LIGHT, 'ON');
        log.info(`Wintergarten Weihnachten: EIN (${reason})`);
    } else if (!wantsOn && bool(I.CHRISTMAS_LIGHT)) {
        sendCmd(I.CHRISTMAS_LIGHT, 'OFF');
        log.info(`Wintergarten Weihnachten: AUS (${reason})`);
    }
}
function scheduleChristmasLight(nowZ, sr, ss) {
    cancelTimer(tChristmasOn, 'christmasOn'); tChristmasOn = null;
    cancelTimer(tChristmasOff, 'christmasOff'); tChristmasOff = null;

    if (!isChristmasOverride(nowZ)) {
        updateChristmasLight('scheduleDay/inaktiv');
        return;
    }

    updateChristmasLight('scheduleDay/catch-up');

    // Nächster Sonnenuntergang → EIN, nächster Sonnenaufgang → AUS
    let nextSunset = ss;
    if (!nextSunset.isAfter(nowZ)) nextSunset = ss.plusDays(1);
    let nextSunrise = sr;
    if (!nextSunrise.isAfter(nowZ)) nextSunrise = sr.plusDays(1);

    tChristmasOn = mkTimer('christmasOn', nextSunset, () => {
        if (isChristmasOverride()) {
            sendCmd(I.CHRISTMAS_LIGHT, 'ON');
            log.info('Wintergarten Weihnachten: EIN (Sonnenuntergang-Timer)');
        }
        tChristmasOn = null;
    });
    tChristmasOff = mkTimer('christmasOff', nextSunrise, () => {
        if (isChristmasOverride()) {
            sendCmd(I.CHRISTMAS_LIGHT, 'OFF');
            log.info('Wintergarten Weihnachten: AUS (Sonnenaufgang-Timer)');
        }
        tChristmasOff = null;
    });
    log.info(`Wintergarten Weihnachten 🗓 Timer: EIN ${fmtHHMM(nextSunset)}, AUS ${fmtHHMM(nextSunrise)}`);
}
function anyPhoneOnline() {
    return bool(I.BRIGITTE) || bool(I.CHRISTOPH);
}
function cancelTimer(t, cacheKey) {
    if (t && typeof t.cancel === 'function') { try { t.cancel(); } catch (_) { } }
    if (cacheKey) cacheStore.remove(CACHE_PREFIX + cacheKey);
}
function mkTimer(cacheKey, zdt, fn) {
    const t = actions.ScriptExecution.createTimer(zdt, () => {
        cacheStore.remove(CACHE_PREFIX + cacheKey);
        fn();
    });
    cacheStore.put(CACHE_PREFIX + cacheKey, t);
    return t;
}
function fmtHHMM(zdt) { return zdt.toLocalTime().toString().substring(0, 5); }

function validateConfiguredItems() {
    const missing = [];
    Object.entries(I).forEach(([key, itemName]) => {
        try {
            if (!items.getItem(itemName)) missing.push(`${key}=${itemName}`);
        } catch (_) {
            missing.push(`${key}=${itemName}`);
        }
    });
    if (missing.length > 0) {
        log.error(`Wintergarten: Fehlende Pflicht-Items: ${missing.join(', ')}`);
        return false;
    }
    log.info(`Wintergarten: ${Object.keys(I).length} konfigurierte Items vorhanden.`);
    return true;
}

validateConfiguredItems();

function eveningOffFor(baseZDT) {
    const dow = baseZDT.dayOfWeek().value();           // 1=Mon..7=Sun
    const mm = (dow === 5 || dow === 6) ? 59 : 30;     // Fri/Sat 23:59 else 23:30
    return baseZDT.withHour(23).withMinute(mm).withSecond(0).withNano(0);
}

function getSunTimes() {
    const srState = items.getItem(I.SUNRISE).state;
    const ssState = items.getItem(I.SUNSET).state;
    
    // Check for NULL/UNDEF before parsing
    if (!srState || srState.toString() === 'NULL' || srState.toString() === 'UNDEF') {
        throw new Error('Sunrise state is NULL/UNDEF');
    }
    if (!ssState || ssState.toString() === 'NULL' || ssState.toString() === 'UNDEF') {
        throw new Error('Sunset state is NULL/UNDEF');
    }
    
    const sr = time.toZDT(srState);
    const ss = time.toZDT(ssState);
    if (!sr || !ss) throw new Error('Astro-Zeiten nicht verfügbar');
    return { sr, ss };
}

function smoothCloud(nowZ) {
    let avg = null;
    try {
        if (persistence && typeof persistence.averageSince === 'function') {
            avg = persistence.averageSince(I.CLOUD, nowZ.minusMinutes(30));
        }
    } catch (_) { }
    let c = 0;
    if (avg != null && Number.isFinite(Number(avg))) c = Number(avg);
    else {
        const st = items.getItem(I.CLOUD).state;
        if (st && st !== 'NULL' && st !== 'UNDEF') c = Number(st);
    }
    if (!Number.isFinite(c)) c = 0;
    if (c < 0) c = 0; if (c > 100) c = 100;
    return c;
}

// Robust Lux reader (QuantityType or "123 lx" string)
function readLux(itemName) {
    const st = items.getItem(itemName).state;
    try {
        if (st && typeof st.toUnit === 'function') {
            const q = st.toUnit('lx');
            if (q && typeof q.floatValue === 'function') return q.floatValue();
        }
    } catch (_) { }
    const m = String(st).match(/-?\d+(?:[.,]\d+)?/);
    if (m) {
        const v = parseFloat(m[0].replace(',', '.'));
        if (Number.isFinite(v)) return v;
    }
    return null;
}

// NEU/VERBESSERT: Konsolidiert die Logik zum Senden des ON/OFF-Kommandos und der Telegram-Meldung
function safeSendCmd(state, reason) {
    const lightItem = I.OUTLET;
    const isON = state === 'ON';

    suppressOverride = true;
    sendCmd(lightItem, state);
    actions.ScriptExecution.createTimer(fromNowMs(200), () => { suppressOverride = false; });

    // Allgemeine Kontextinfos
    const lux = readLux(I.LUX);
    const luxTxt = lux !== null ? `(${Math.round(lux)} lx)` : '';
    const autoStatus = bool(I.AUTO) ? '✅' : '❌';
    const overrideStatus = bool(I.OVERRIDE) ? '🤚 Override' : '✅ Auto-Mode';

    let tgMsg = `💡 Wintergarten ${isON ? 'EIN' : 'AUS'} – (unbekannter Grund)`;

    if (isON) {
        // Bessere Meldung beim EINSCHALTEN: Führt Grund und aktuelle Modi auf
        tgMsg = `💡 Wintergarten EIN – ${reason}${luxTxt}. (Modus: ${autoStatus} ${overrideStatus})`;
    } else {
        // Bessere Meldung beim AUSSCHALTEN (Switch)
        switch (reason) {
            case 'Lux OFF':
                tgMsg = `🔆 Wintergarten AUS – Lux > ${LUX_OFF} ${luxTxt}.`;
                break;
            case 'Präsenzverlust':
                tgMsg = `📴 Wintergarten AUS – beide Handys offline (verzögert ${PHONE_OFF_DELAY_MIN} Min).`;
                break;
            case 'Morgen Off':
                tgMsg = '☀️ Wintergarten AUS (morgendliches Abschalten).';
                break;
            case 'Abend Off':
                tgMsg = `🌙 Wintergarten AUS (planmäßig ${fmtHHMM(time.ZonedDateTime.now())}).`;
                break;
            case 'Spätestens 07:30':
                tgMsg = '⏰ Wintergarten AUS – spätestens 07:30 Uhr erreicht.';
                break;
            case 'Sicherheitsabschaltung':
                tgMsg = '🚨 Wintergarten AUS – Sicherheitsabschaltung 00:01 Uhr.';
                break;
            case 'Nachtblockade':
                // Präziser, warum die Blockade greift
                tgMsg = '🚫 Wintergarten AUS – **Nachtblockade** aktiv (Einschalten blockiert bis 05:50 Uhr).';
                break;
            case 'Außerhalb Zeitfenster':
                tgMsg = '🔌 Wintergarten AUS – Außerhalb regulärem Zeitfenster.';
                break;
            default:
                log.warn(`Unknown reason for safeSendCmd OFF: ${reason}`);
                return;
        }
    }
    sendTg(tgMsg);
}

// NEUE HELFERFUNKTION (Kürzung): Berechnet alle Zeitfenster nur einmal
function getLightWindows(nowZ) {
    const dow = nowZ.dayOfWeek().value(); // 1=Mon..7=Sun
    const isHoliday = actions.Ephemeris ? actions.Ephemeris.isBankHoliday() : false;
    let sr, ss;
    try {
        ({ sr, ss } = getSunTimes());
    } catch (e) {
        log.warn(`Wintergarten ⚠️ Astro-Zeiten nicht verfügbar in getLightWindows: ${e}`);
        // Fallback: feste Zeiten 07:00 / 17:30
        sr = nowZ.withHour(7).withMinute(0).withSecond(0).withNano(0);
        ss = nowZ.withHour(17).withMinute(30).withSecond(0).withNano(0);
    }
    const adj = Math.floor((smoothCloud(nowZ) * MAX_CLOUD_ADJ_MIN) / 100);
    const presenceOn = isPresenceActive();

    // ---- MORGENFENSTER ----
    const morningOnFixed = nowZ.withHour(5).withMinute(50).withSecond(0).withNano(0);
    let morningOffEnd = sr.plusMinutes(adj).minusMinutes(10).withSecond(0).withNano(0);
    const latest0730 = nowZ.withHour(7).withMinute(30).withSecond(0).withNano(0);
    if (morningOffEnd.isAfter(latest0730)) morningOffEnd = latest0730;

    const weekdayNoHoliday = (dow >= 1 && dow <= 5) && !isHoliday;
    const inMorning =
        weekdayNoHoliday &&
        morningOffEnd.isAfter(morningOnFixed) &&
        nowZ.isAfter(morningOnFixed) &&
        nowZ.isBefore(morningOffEnd);

    // ---- ABENDFENSTER ----
    // Basis: Sonnenuntergang minus Bewölkungsanpassung (kein fixer Vorlauf mehr)
    let eveningOffsetMin = 0 - adj;
    if (eveningOffsetMin < -30) eveningOffsetMin = -30; // Begrenzung: max. 30min früher
    const baseEveningStart = ss.plusMinutes(eveningOffsetMin).withSecond(0).withNano(0);

    const wk18 = nowZ.withHour(18).withMinute(0).withSecond(0).withNano(0);
    const wk12 = nowZ.withHour(12).withMinute(0).withSecond(0).withNano(0);

    let eveningStart;
    if (weekdayNoHoliday) {
        // Werktags: bei Präsenz aktiv frühestens 18:00, sonst wie Basis
        if (presenceOn) {
            eveningStart = baseEveningStart.isBefore(wk18) ? wk18 : baseEveningStart;
        } else {
            eveningStart = baseEveningStart;
        }
    } else {
        // Wochenende: frühestens 12:00, sonst Basis
        eveningStart = baseEveningStart.isBefore(wk12) ? wk12 : baseEveningStart;
    }

    const hardOff = eveningOffFor(nowZ); // 23:30 (So–Do) / 23:59 (Fr/Sa)
    const inEveningWindow = nowZ.isAfter(eveningStart) && nowZ.isBefore(hardOff);

    // ---- NACHTBLOCKADE ----
    const morningStart = morningOnFixed;
    const isWeekendMorning = (dow === 6 || dow === 7) && nowZ.isBefore(wk12);
    const isNightBlock = nowZ.isBefore(morningStart) || nowZ.isAfter(hardOff) || isWeekendMorning;

    // ---- GESAMT-ZULÄSSIGES LICHTFENSTER ----
    const inAllowedWindow = (inMorning || inEveningWindow) && !isNightBlock;

    return {
        inMorning,
        inEveningWindow,
        inAllowedWindow,
        isNightBlock,
        hardOff,
        morningOnFixed,
        morningOffEnd,
        eveningStart,
        adjSunset: eveningStart
    };
}


// ==== Day scheduling ====
function scheduleDay(retryCount) {
    retryCount = (typeof retryCount === 'number') ? retryCount : 0;
    const MAX_RETRIES = 5;
    const RETRY_DELAY_SEC = 60;
    const nowZ = time.ZonedDateTime.now();
    try {
    const { sr, ss } = getSunTimes();
    const cloudSmooth = smoothCloud(nowZ);
    const adj = Math.floor((cloudSmooth * MAX_CLOUD_ADJ_MIN) / 100);

    const adjSunrise = sr.plusMinutes(adj);
    const adjSunset = ss.minusMinutes(adj);

    // NEU: Verwende zentrale Zeitfenster-Logik
    const windows = getLightWindows(nowZ);

    // Morgen-Zeiten
    const morningOn = windows.morningOnFixed;
    const morningOff0 = windows.morningOffEnd;

    // Abend-Zeiten
    const eveningOn0 = windows.adjSunset;

    // Heute/ morgen mappen
    const offToday = eveningOffFor(nowZ);
    const eveningOff = offToday.isAfter(nowZ) ? offToday : eveningOffFor(nowZ.plusDays(1));
    const morningOff = morningOff0.isAfter(nowZ) ? morningOff0 : morningOff0.plusDays(1);
    const eveningOn = eveningOn0.isAfter(nowZ) ? eveningOn0 : eveningOn0.plusDays(1);

    // Log
    log.info(`Wintergarten ⏱ Jetzt: ${nowZ} | 🌅 Off(morgens): ${fmtHHMM(morningOff)} | 🌇 On(abends): ${fmtHHMM(eveningOn)} | 🌙 Off(abends): ${fmtHHMM(eveningOff)} | ☁️ ${cloudSmooth}% (±${adj} min)`);

    // --- Morning ON @05:50 nur Mo–Fr, keine Feiertage ---
    const dowToday = nowZ.dayOfWeek().value();          // 1=Mo..7=So
    const isHoliday = actions.Ephemeris.isBankHoliday(); // heute
    const weekdayOK = (dowToday >= 1 && dowToday <= 5) && !isHoliday; // ACHTUNG: Nur Mo-Fr

    const morningOffEndToday = windows.morningOffEnd; // Verwende berechneten Wert
    // Timer kann nur gesetzt werden, wenn es ein Wochentag ist UND der Timer-Zeitpunkt noch vor uns liegt.
    const canMorningOn = weekdayOK && morningOn.isAfter(nowZ) && morningOffEndToday.isAfter(morningOn);

    // Alte Timer räumen
    cancelTimer(tEveningOn, 'eveningOn'); tEveningOn = null;
    cancelTimer(tMorningOff, 'morningOff'); tMorningOff = null;
    cancelTimer(tEveningOff, 'eveningOff'); tEveningOff = null;
    cancelTimer(tLuxMorning, 'luxMorning'); tLuxMorning = null;
    cancelTimer(tMorningOn, 'morningOn'); tMorningOn = null;

    if (canMorningOn) {
        tMorningOn = mkTimer('morningOn', morningOn, () => {
            const autoOK = bool(I.AUTO) && !bool(I.AWAY) && !bool(I.OVERRIDE);
            const present = isPresenceActive() ? anyPhoneOnline() : true;
            log.info(`Wintergarten ⏳ Morning-ON-Timer feuert: autoOK=${autoOK}, present=${present}, light=${items.getItem(I.OUTLET).state}`);
            if (autoOK && present && !bool(I.OUTLET)) {
                safeSendCmd('ON', 'Morning-ON-Timer');
            }
            tMorningOn = null;
        });
    }

    // --- Catch-up: im Abendfenster sofort einschalten (wenn erlaubt) ---
    const eveningOnNow = windows.adjSunset; // "heute"-Referenz (adjusted sunset + 10 min)
    const hardOffToday = windows.hardOff;
    const autoOK = bool(I.AUTO) && !bool(I.AWAY) && !bool(I.OVERRIDE);

    // Das Catch-up nur durchführen, wenn die Zeit VOR dem harten Abend-Aus liegt.
    if (nowZ.isAfter(eveningOnNow) && nowZ.isBefore(hardOffToday) && autoOK && (isPresenceActive() ? anyPhoneOnline() : true) && !bool(I.OUTLET)) {
        log.info('Wintergarten ⚡ Catch-up: Im Abendfenster und Licht AUS → sofort einschalten.');
        safeSendCmd('ON', 'Catch-up Evening');
    }

    // --- Abend-EIN ---
    // Der Bewölkungs-Sensor (OpenWeatherMap) aktualisiert sich nur selten (oft <1x/Stunde).
    // Dadurch kann der bei der letzten Planung berechnete Vorlauf (bis zu 15 Min) veraltet
    // sein, wenn der Himmel bis zum Abend aufklart. Beim Feuern des Timers wird die
    // Bewölkungsanpassung daher mit den aktuellsten Daten neu geprüft; ist der frisch
    // berechnete Startzeitpunkt noch nicht erreicht, wird der Timer verschoben statt
    // verfrüht einzuschalten.
    const fireOrRescheduleEveningOn = (rescheduleCount) => {
        rescheduleCount = (typeof rescheduleCount === 'number') ? rescheduleCount : 0;
        const nowFire = time.ZonedDateTime.now();
        const freshWindows = getLightWindows(nowFire);
        if (rescheduleCount < 5 && freshWindows.eveningStart.isAfter(nowFire)) {
            log.info(`Wintergarten ⏳ Abend-Timer: Himmel hat sich aufgeklart, echter Start erst ${fmtHHMM(freshWindows.eveningStart)} → Timer wird verschoben.`);
            tEveningOn = mkTimer('eveningOn', freshWindows.eveningStart, () => fireOrRescheduleEveningOn(rescheduleCount + 1));
            return;
        }
        const aOK = bool(I.AUTO) && !bool(I.AWAY) && !bool(I.OVERRIDE);
        const present = isPresenceActive() ? anyPhoneOnline() : true;
        log.info(`Wintergarten ⏳ Abend-Timer feuert: autoOK=${aOK}, present=${present}, light=${items.getItem(I.OUTLET).state}`);
        if (aOK && present && !bool(I.OUTLET)) {
            safeSendCmd('ON', 'Abend-Timer');
        }
        tEveningOn = null;
    };
    tEveningOn = mkTimer('eveningOn', eveningOn, () => fireOrRescheduleEveningOn(0));

    // --- Morgen-AUS (dynamisch, spätestens 07:30) ---
    if (morningOff.isAfter(morningOn)) {
        tMorningOff = mkTimer('morningOff', morningOff, () => {
            log.info(`Wintergarten ⏳ Morgen-Off-Timer feuert: light=${items.getItem(I.OUTLET).state}`);
            if (bool(I.OUTLET)) {
                safeSendCmd('OFF', 'Morgen Off');
            }
            tMorningOff = null;
        });
    }

    // --- Morgen: regelmäßiger Lux-Off-Check bis 07:30 (alle 2 Min, solange Licht an) ---
    const INTERVAL_MIN = 2;
    const deadline0730 = nowZ.withHour(7).withMinute(30).withSecond(0).withNano(0);

    const luxOffCheck = () => {
        const lux = readLux(I.LUX);
        const isLightOn = bool(I.OUTLET);
        if (lux !== null && lux > LUX_OFF && isLightOn) {
            safeSendCmd('OFF', 'Lux OFF');
            log.info(`Wintergarten ⏱ Licht morgens ausgeschaltet durch Lux (${Math.round(lux)} lx > ${LUX_OFF})`);
        }
    };

    const scheduleLuxOffUntil0730 = () => {
        tLuxMorning = mkTimer('luxMorning', time.ZonedDateTime.now().plusMinutes(INTERVAL_MIN), () => {
            const now2 = time.ZonedDateTime.now();
            const isOn = bool(I.OUTLET);
            if (now2.isAfter(deadline0730)) {
                if (isOn) {
                    safeSendCmd('OFF', 'Spätestens 07:30');
                }
                tLuxMorning = null; // loop beenden
                return;
            }
            luxOffCheck();
            if (isOn) scheduleLuxOffUntil0730(); else tLuxMorning = null;
        });
    };

    // Loop nur starten, wenn aktuell AN und vor 07:30
    if (bool(I.OUTLET) && nowZ.isBefore(deadline0730)) scheduleLuxOffUntil0730();

    // --- Abend-AUS ---
    tEveningOff = mkTimer('eveningOff', eveningOff, () => {
        const aOK = bool(I.AUTO) && !bool(I.AWAY) && !bool(I.OVERRIDE);
        log.info(`Wintergarten ⏳ Abend-Off-Timer feuert: autoOK=${aOK}, light=${items.getItem(I.OUTLET).state}`);
        if (aOK && bool(I.OUTLET)) {
            safeSendCmd('OFF', 'Abend Off');

            // Timeout zur Deaktivierung des Lux-Checks
            actions.ScriptExecution.createTimer(fromNowMs(500), () => {
                // Der LUX-Check darf nach dieser Zeit nicht mehr zum Einschalten führen
            });
        }
        tEveningOff = null;
    });

    // Weihnachtslicht: Sonne nur im Weihnachts-Override planen
    scheduleChristmasLight(nowZ, sr, ss);

    log.info(`Wintergarten 🗓 Tages-Timer gesetzt: eveningOn=${eveningOn}, morningOff=${morningOff}, eveningOff=${eveningOff}`);
    } catch (e) {
        if (retryCount < MAX_RETRIES) {
            log.warn(`Wintergarten Tagesplanung fehlgeschlagen (Versuch ${retryCount + 1}/${MAX_RETRIES}), Retry in ${RETRY_DELAY_SEC}s: ${e}`);
            actions.ScriptExecution.createTimer(
                time.ZonedDateTime.now().plusSeconds(RETRY_DELAY_SEC),
                () => scheduleDay(retryCount + 1)
            );
        } else {
            log.error(`Wintergarten Fehler bei Tagesplanung nach ${MAX_RETRIES} Versuchen: ${e}`);
            sendTg(`⚠️ Wintergarten: Fehler bei Tagesplanung nach ${MAX_RETRIES} Versuchen: ${e}`);
        }
    }
}

// ==== Rules ====

// Init & Tagesplanung
rules.JSRule({
    name: 'WG Init & Tagesplanung (JS)',
    description: 'Plan timers from astro + cloud, catch-up evening window',
    triggers: [
        SYS_START_TRIGGER(),
        triggers.ChannelEventTrigger('astro:sun:home:rise#event', 'START'),
        triggers.ChannelEventTrigger('astro:sun:home:set#event', 'START'),
        triggers.ItemStateChangeTrigger(I.CLOUD)
    ],
    execute: () => {
        if (bool(I.AWAY)) {
            cancelTimer(tEveningOn, 'eveningOn'); tEveningOn = null;
            cancelTimer(tMorningOff, 'morningOff'); tMorningOff = null;
            cancelTimer(tEveningOff, 'eveningOff'); tEveningOff = null;
            cancelTimer(tLuxMorning, 'luxMorning'); tLuxMorning = null;
            cancelTimer(tMorningOn, 'morningOn'); tMorningOn = null;
            log.info('Wintergarten 🧳 Away aktiv: Tages-Timer ausgesetzt.');
            // Weihnachtslicht unabhängig von Away weiter nach Sonne planen
            try {
                const nowZ = time.ZonedDateTime.now();
                const { sr, ss } = getSunTimes();
                scheduleChristmasLight(nowZ, sr, ss);
            } catch (e) {
                log.warn(`Wintergarten Weihnachten: Planung bei Away fehlgeschlagen: ${e}`);
            }
            return;
        }
        scheduleDay();
    }
});

// tägliche Neuplanung 00:02
rules.JSRule({
    name: 'WG Replan 00:02',
    triggers: [triggers.GenericCronTrigger('0 2 0 * * ?')],
    execute: () => scheduleDay(0)
});

// Reaktion auf Änderung der Präsenz-Enable-Flag
rules.JSRule({
    name: 'WG Präsenz-Enable geändert',
    triggers: [triggers.ItemStateChangeTrigger(I.PRESENCE)],
    execute: () => {
        if (isChristmasOverride()) {
            cancelPresenceOffTimer('Weihnachtsmodus');
            log.info('Wintergarten 🎄 Präsenz-Enable ignoriert (Weihnachts-Override aktiv).');
            return;
        }
        const enabled = isPresenceEnabled();
        if (!enabled) {
            cancelPresenceOffTimer();
            log.info('Wintergarten ⏸ Präsenz-Erkennung pausiert (Schalter OFF).');
            // Präsenz AUS: Abendmodus ab Sonnenuntergang bis Off → sofort einschalten, wenn im Abendfenster
            const autoOK = bool(I.AUTO) && !bool(I.AWAY) && !bool(I.OVERRIDE);
            const nowZ = time.ZonedDateTime.now();
            const windows = getLightWindows(nowZ);
            if (autoOK && !bool(I.OUTLET) && windows.inEveningWindow) {
                safeSendCmd('ON', 'Präsenz pausiert: Abendmodus ab Sonnenuntergang');
            }
        } else {
            log.info('Wintergarten ▶ Präsenz-Erkennung wieder aktiv (Schalter ON).');
            // Optional: Wenn beide offline und Licht an, jetzt Verzögerungs-Timer starten
            if (!anyPhoneOnline() && bool(I.OUTLET) && tPresenceOff === null) {
                log.info(`Wintergarten ⏳ Präsenz wieder aktiv, beide offline → Starte ${PHONE_OFF_DELAY_MIN} Min Ausschalt-Timer.`);
                tPresenceOff = mkTimer('presenceOff', time.ZonedDateTime.now().plusMinutes(PHONE_OFF_DELAY_MIN), () => {
                    if (!isChristmasOverride() && !anyPhoneOnline() && bool(I.OUTLET)) {
                        safeSendCmd('OFF', 'Präsenzverlust');
                    }
                    tPresenceOff = null;
                });
            }
        }
    }
});

// Weihnachtsmodus ein/aus: Presence unterdrücken, Weihnachtslicht nach Sonne planen
rules.JSRule({
    name: 'WG Weihnachtsmodus geändert',
    triggers: [triggers.ItemStateChangeTrigger(I.CHRISTMAS)],
    execute: () => {
        const nowZ = time.ZonedDateTime.now();
        if (isChristmasOverride(nowZ)) {
            cancelPresenceOffTimer('Weihnachtsmodus ON');
            log.info('Wintergarten 🎄 Weihnachts-Override aktiv: Präsenz unterdrückt, Weihnachtslicht nach Sonne.');
        } else {
            log.info('Wintergarten 🎄 Weihnachts-Override aus: normale Wintergarten-Logik.');
        }
        try {
            const { sr, ss } = getSunTimes();
            scheduleChristmasLight(nowZ, sr, ss);
        } catch (e) {
            updateChristmasLight('Weihnachtsmodus-Wechsel');
            log.warn(`Wintergarten Weihnachten: Astro bei Moduswechsel fehlt: ${e}`);
        }
        if (!bool(I.AWAY)) scheduleDay();
    }
});

// Sicherheitsabschaltung 00:01
rules.JSRule({
    name: 'WG Safety Off 00:01',
    triggers: [triggers.GenericCronTrigger('0 1 0 * * ?')],
    execute: () => {
        if (bool(I.OUTLET)) {
            safeSendCmd('OFF', 'Sicherheitsabschaltung');
        }
    }
});

// Manueller Override bei Kommandos (mit Auto-Suppress)
rules.JSRule({
    name: 'WG Override bei manueller Änderung (JS)',
    triggers: [triggers.ItemCommandTrigger(I.OUTLET)],
    execute: () => {
        if (suppressOverride) {
            log.debug('Wintergarten override suppressed by auto-command flag');
            return;
        }
        if (bool(I.AUTO)) {
            sendCmd(I.OVERRIDE, 'ON');
            log.info('Wintergarten ✋ Manueller Override gesetzt (läuft nach 2h ab).');
            if (tOverrideEnd) cancelTimer(tOverrideEnd, 'overrideEnd');
            tOverrideEnd = mkTimer('overrideEnd', time.ZonedDateTime.now().plusHours(2), () => {
                sendCmd(I.OVERRIDE, 'OFF');
                log.info('Wintergarten ⌛ Manueller Override automatisch beendet (2h).');
                tOverrideEnd = null;
            });
        }
    }
});

// ---- Rule: WG Präsenz-Logik (JS) – verkürzt durch neue Helferfunktion ----
rules.JSRule({
    name: 'WG Präsenz-Logik (JS)',
    triggers: [
        triggers.ItemStateChangeTrigger(I.BRIGITTE),
        triggers.ItemStateChangeTrigger(I.CHRISTOPH)
    ],
    execute: () => {
        // Weihnachts-Override: Ab-/Anwesenheitserkennung komplett unterdrücken
        if (isChristmasOverride()) {
            cancelPresenceOffTimer('Weihnachtsmodus');
            log.info('Wintergarten 🎄 Präsenz-Event ignoriert (Weihnachts-Override).');
            return;
        }
        // Präsenz-Logik komplett pausieren, wenn deaktiviert
        if (!isPresenceEnabled()) {
            cancelPresenceOffTimer();
            log.info('Wintergarten ⏸ Präsenz-Erkennung pausiert: Ignoriere Präsenz-Events.');
            return;
        }
        const anyPh = anyPhoneOnline();
        const bothOff = (!anyPh);
        const autoOK = bool(I.AUTO) && !bool(I.AWAY) && !bool(I.OVERRIDE);
        const isOn = bool(I.OUTLET);

        log.info(`Wintergarten 👥 Präsenz-Event: anyPhone=${anyPh}, autoOK=${autoOK}, light=${items.getItem(I.OUTLET).state}`);

        // 1) Timer für verzögertes Ausschalten bei Präsenzverlust
        if (bothOff) {
            if (isOn && tPresenceOff === null) {
                log.info(`Wintergarten ⏳ Beide Handys offline. Starte ${PHONE_OFF_DELAY_MIN} Min Timer zum Ausschalten.`);
                tPresenceOff = mkTimer('presenceOff', time.ZonedDateTime.now().plusMinutes(PHONE_OFF_DELAY_MIN), () => {
                    if (!isChristmasOverride() && !anyPhoneOnline() && bool(I.OUTLET)) {
                        safeSendCmd('OFF', 'Präsenzverlust');
                    }
                    tPresenceOff = null;
                });
            }
            return;
        }

        // 2) Mindestens ein Handy online
        if (anyPh) {
            if (tPresenceOff) {
                cancelTimer(tPresenceOff, 'presenceOff');
                tPresenceOff = null;
                log.info('Wintergarten ❌ Präsenz wiederhergestellt. Ausschalt-Timer abgebrochen.');
            }

            if (!autoOK || isOn) return;

            const nowZ = time.ZonedDateTime.now();
            const lux = readLux(I.LUX);
            const windows = getLightWindows(nowZ); // NEU: Zeitfenster abrufen

            const windowTxt = windows.inMorning ? 'Morning-ON-Timer' : windows.inEveningWindow ? 'Abend-Timer' : 'Präsenz erkannt (außerhalb Timer)';

            // Korrigiert: Nutzt inAllowedWindow aus getLightWindows
            if (windows.inAllowedWindow && lux !== null && lux < LUX_ON) {
                safeSendCmd('ON', `Präsenz erkannt (${windowTxt})`);
            } else if (!windows.inAllowedWindow) {
                log.info('Wintergarten ⛔ Präsenz erkannt, aber außerhalb Ein-Zeitfenster → kein Einschalten.');
            } else if (lux !== null && lux >= LUX_ON) {
                log.info(`Wintergarten 🔆 Präsenz erkannt, aber zu hell (Lux: ${Math.round(lux)} lx) → kein Einschalten.`);
            }
        }
    }
});


// ---- Rule: WG Lux-Hysterese (JS) – verkürzt durch neue Helferfunktion ----
rules.JSRule({
    name: 'WG Lux-Hysterese (JS)',
    triggers: [triggers.ItemStateUpdateTrigger(I.LUX)],
    execute: () => {
        // 1) Gate: Automation aktiv?
        const autoOK = bool(I.AUTO) && !bool(I.AWAY) && !bool(I.OVERRIDE);
        if (!autoOK) { log.debug(`Wintergarten ⏭️ Lux-Regel übersprungen: autoOK=${autoOK}`); return; }

        // 2) Lux robuster Reader
        const lux = readLux(I.LUX);
        if (lux === null) {
            log.warn('Wintergarten ⚠️ Luxwert nicht lesbar: ' + String(items.getItem(I.LUX).state));
            return;
        }

        // 3) Zeit-/Kalenderkontext und Blockaden
        const nowZ = time.ZonedDateTime.now();
        const windows = getLightWindows(nowZ); // NEU: Zeitfenster abrufen
        const presenceOn = isPresenceActive();
        const present = presenceOn ? anyPhoneOnline() : true;
        const isLightOn = bool(I.OUTLET);

        // 4) Außerhalb Zeitfenster: hart AUS (Nachtblockade)
        // Die Logik in getLightWindows blockiert jetzt den gesamten Samstag/Sonntag Morgen
        if (!windows.inAllowedWindow || windows.isNightBlock) {
            if (isLightOn) {
                // Sende Warnung nur, wenn nicht die planmäßige Ausschaltzeit
                const reason = windows.isNightBlock ? 'Nachtblockade' : 'Außerhalb Zeitfenster';
                safeSendCmd('OFF', reason);
            }
            log.info('Wintergarten ⛔ Kein Licht erlaubt – außerhalb Licht-Zeitfenster.');
            return;
        }

        // 5) Hysterese mit Präsenz-Gate für das Einschalten
        log.debug(`Wintergarten 📊 Lux=${lux} lx, light=${items.getItem(I.OUTLET).state} (ON<${LUX_ON}, OFF>${LUX_OFF}) | morning=${windows.inMorning} evening=${windows.inEveningWindow} | present=${present}`);

        if (lux < LUX_ON && !isLightOn) {
            if (present) {
                const windowTxt = windows.inMorning ? 'Morning-ON-Timer' : 'Abend-Timer';
                safeSendCmd('ON', `Lux < ${LUX_ON} (${windowTxt})`);
            } else {
                log.debug(`Wintergarten 🙅 Kein Einschalten: dunkel aber keine Präsenz (Lux=${lux})`);
            }
        } else if (lux > LUX_OFF && isLightOn) {
            // Abendfenster: Lux-OFF immer unterdrücken – Licht bleibt bis Abend-Off-Timer
            if (windows.inEveningWindow) {
                log.debug('Wintergarten 🔒 Lux-OFF unterdrückt (Abendfenster aktiv).');
            } else {
                safeSendCmd('OFF', 'Lux OFF');
            }
        }
    }
});

// Prüft, ob der echte Lux-Sensor (LUMI/Aqara) noch aktuelle Werte liefert.
// Ist er länger als LUX_SENSOR_STALE_MIN nicht mehr gesehen worden (z.B. Batterie leer,
// Zigbee-Verbindung verloren), gilt er als ausgefallen und die Synthetic-Lux-Berechnung
// darf als Fallback einspringen.
function isRealLuxSensorFresh(nowZ) {
    try {
        const st = items.getItem(I.LUX_LAST_SEEN).state;
        if (!st || st.toString() === 'NULL' || st.toString() === 'UNDEF') return false;
        const lastSeen = time.toZDT(st);
        if (!lastSeen) return false;
        return time.Duration.between(lastSeen, nowZ).toMinutes() < LUX_SENSOR_STALE_MIN;
    } catch (_) {
        return false;
    }
}

// Synthetischer Innen-Lux (alle 5 min + bei Astro/Cloud) – nur als Fallback,
// solange der echte Lux-Sensor (WG_LuxInside via LUMI/Aqara) keine aktuellen Werte liefert.
rules.JSRule({
    name: 'WG Synthetic Lux (fallback, JS)',
    triggers: [
        triggers.GenericCronTrigger('0 */5 * * * ?'),
        triggers.ItemStateChangeTrigger(I.CLOUD),
        triggers.ChannelEventTrigger('astro:sun:home:rise#event', 'START'),
        triggers.ChannelEventTrigger('astro:sun:home:set#event', 'START')
    ],
    execute: () => {
        const nowCheck = time.ZonedDateTime.now();
        if (isRealLuxSensorFresh(nowCheck)) {
            log.debug('Wintergarten 🧮 Synthetic Lux: übersprungen, echter Sensor liefert aktuelle Werte.');
            return;
        }
        log.info('Wintergarten 🧮 Synthetic Lux: echter Sensor veraltet/ausgefallen → Fallback-Berechnung.');

        try {
            let sr, ss;
            try {
                ({ sr, ss } = getSunTimes());
            } catch (astroErr) {
                log.warn(`Wintergarten ⚠️ Astro-Zeiten für Lux-Berechnung nicht verfügbar: ${astroErr}`);
                postUpd(I.LUX, '0 lx');
                return;
            }

            const nowZ = time.ZonedDateTime.now();
            const dayLenMin = time.Duration.between(sr, ss).toMinutes();

            let daylight = 0.0;
            if (dayLenMin > 0) {
                const sinceRise = time.Duration.between(sr, nowZ).toMinutes();
                if (sinceRise >= 0 && sinceRise <= dayLenMin) {
                    const phase = (sinceRise / dayLenMin) * Math.PI;
                    const s = Math.sin(phase);
                    if (s > 0.0) daylight = s; // 0→1→0
                }
            }
            // Stellen Sie sicher, dass daylight immer eine Zahl ist
            daylight = Number.isFinite(daylight) ? daylight : 0.0;

            let cloud = 0;
            const st = items.getItem(I.CLOUD).state;
            if (st && st !== 'NULL' && st !== 'UNDEF') cloud = Number(st);
            if (!Number.isFinite(cloud)) cloud = 0;
            if (cloud < 0) cloud = 0; if (cloud > 100) cloud = 100;

            // Konvertierung der Cloud-Bedeckung in einen Faktor [0.0 bis 1.0]
            const c = cloud / 100.0;

            // Robuste Berechnung: Alle Faktoren sind numerisch
            const outdoorLux = 120000.0 * daylight * (1.0 - 0.75 * c * c * c);
            const kRoom = 0.06;
            let indoorLux = Math.round(outdoorLux * kRoom);
            if (indoorLux < 0) indoorLux = 0;

            log.info(`Wintergarten 🧮 Synthetic Lux: daylight=${daylight.toFixed(3)}, cloud=${cloud}% → ${indoorLux} lx. (Poste Update)`);
            postUpd(I.LUX, `${indoorLux} lx`);

        } catch (e) {
            log.error(`Wintergarten 🛑 Fehler in Synthetic Lux Regel: ${e.toString()}`);
        }
    }
});

