/**
 * Wintergarten – Weihnachtsbeleuchtung nach Advent/Sonnenstand
 *
 * Ablage: $OPENHAB_CONF/automation/js/wintergarten-weihnachtslicht.js
 * Benötigt: JavaScript Scripting Add-on (openhab-js)
 *
 * Logik:
 * - Master-Schalter WG_Weihnachten aktiviert die Automatik
 * - Aktiv nur vom 1. Advent bis einschließlich 06.01.
 * - Licht AUS zu SunriseTime
 * - Licht EIN zu SunsetTime
 * - Optional ergänzend früher EIN, wenn WG_LuxInside unter dem Dunkel-Schwellwert liegt
 */

const { rules, triggers, items, time } = require('openhab');
const LocalDate = Java.type('java.time.LocalDate');
const DayOfWeek = Java.type('java.time.DayOfWeek');

const ITEM = {
  christmasMode: 'WG_Weihnachten',
  christmasLights: 'WG_Weihnachtslicht',
  sunrise: 'SunriseTime',
  sunset: 'SunsetTime',
  luxInside: 'WG_LuxInside'
};

const LUX_SENSOR_ENABLED = true;
const LUX_DARK_THRESHOLD = 50;
const EARLIEST_SENSOR_ON_HOUR = 14;

function itemExists(itemName) {
  try {
    return !!items.getItem(itemName);
  } catch (e) {
    return false;
  }
}

function itemState(itemName) {
  const it = items.getItem(itemName);
  if (!it || it.isUninitialized || it.state === 'NULL' || it.state === 'UNDEF') return null;
  return String(it.state);
}

function switchOn(itemName) {
  return itemState(itemName) === 'ON';
}

function ensureDefaults() {
  const auto = items.getItem(ITEM.christmasMode);
  if (auto && (auto.isUninitialized || auto.state === 'NULL' || auto.state === 'UNDEF')) {
    auto.postUpdate('ON');
  }
}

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

function isChristmasSeason(now) {
  const today = now.toLocalDate();
  const thisYear = now.year();
  const seasonStartThisYear = firstAdvent(thisYear);
  const seasonEndThisYear = LocalDate.of(thisYear + 1, 1, 6);

  if (!today.isBefore(seasonStartThisYear) && !today.isAfter(seasonEndThisYear)) {
    return true;
  }

  const seasonStartLastYear = firstAdvent(thisYear - 1);
  const seasonEndLastYear = LocalDate.of(thisYear, 1, 6);
  return !today.isBefore(seasonStartLastYear) && !today.isAfter(seasonEndLastYear);
}

function getDateTimeState(itemName) {
  const state = itemState(itemName);
  if (!state) return null;
  try {
    return time.toZDT(state);
  } catch (e) {
    console.warn('Wintergarten Weihnachten: ungueltiges DateTime-Item ' + itemName + ': ' + state);
    return null;
  }
}

function luxValue() {
  const state = itemState(ITEM.luxInside);
  if (state === null) return null;
  // Number:Illuminance kann "42 lx" o.ae. liefern
  const n = Number(String(state).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function darkSensorRequestsOn(now) {
  if (!LUX_SENSOR_ENABLED || !itemExists(ITEM.luxInside)) return false;
  if (now.hour() < EARLIEST_SENSOR_ON_HOUR) return false;
  const lux = luxValue();
  if (lux === null) return false;
  return lux < LUX_DARK_THRESHOLD;
}

function desiredLightsOn(now, sunrise, sunset) {
  const beforeSunrise = sunrise && now.isBefore(sunrise);
  const afterSunset = sunset && !now.isBefore(sunset);
  const sensorWantsOn = darkSensorRequestsOn(now);
  return beforeSunrise || afterSunset || sensorWantsOn;
}

function updateChristmasLights(reason) {
  ensureDefaults();

  const lights = items.getItem(ITEM.christmasLights);
  if (!lights) {
    console.warn('Wintergarten Weihnachten: Ziel-Item fehlt: ' + ITEM.christmasLights);
    return;
  }

  const now = time.ZonedDateTime.now();
  const enabled = switchOn(ITEM.christmasMode);
  const inSeason = isChristmasSeason(now);
  const sunrise = getDateTimeState(ITEM.sunrise);
  const sunset = getDateTimeState(ITEM.sunset);

  if (!enabled || !inSeason) {
    if (lights.state !== 'OFF') {
      lights.sendCommand('OFF');
    }
    console.info(
      'Wintergarten Weihnachten: AUS (' +
        reason +
        ', enabled=' +
        enabled +
        ', season=' +
        inSeason +
        ')'
    );
    return;
  }

  if (!sunrise || !sunset) {
    console.warn(
      'Wintergarten Weihnachten: Astro-Items fehlen oder sind leer (' +
        ITEM.sunrise +
        ', ' +
        ITEM.sunset +
        ')'
    );
    return;
  }

  const wantsOn = desiredLightsOn(now, sunrise, sunset);
  const currentOn = lights.state === 'ON';

  if (wantsOn && !currentOn) {
    lights.sendCommand('ON');
    console.info('Wintergarten Weihnachten: EIN (' + reason + ')');
  } else if (!wantsOn && currentOn) {
    lights.sendCommand('OFF');
    console.info('Wintergarten Weihnachten: AUS (' + reason + ')');
  } else {
    console.debug(
      'Wintergarten Weihnachten: unveraendert=' +
        lights.state +
        ' (' +
        reason +
        ', lux=' +
        luxValue() +
        ')'
    );
  }
}

rules.JSRule({
  name: 'Wintergarten Weihnachtsbeleuchtung',
  description: 'Schaltet Weihnachtsbeleuchtung vom 1. Advent bis 06.01. nach SunriseTime/SunsetTime',
  triggers: [
    triggers.ItemStateChangeTrigger(ITEM.christmasMode),
    triggers.ItemStateChangeTrigger(ITEM.sunrise),
    triggers.ItemStateChangeTrigger(ITEM.sunset),
    triggers.GenericCronTrigger('0 0/5 * * * ?')
  ].concat(itemExists(ITEM.luxInside) ? [triggers.ItemStateChangeTrigger(ITEM.luxInside)] : []),
  execute: (event) => {
    const reason = event && event.eventType ? event.eventType : 'manual';
    updateChristmasLights(reason);
  }
});
