// Schalter Heizungskeller (deCONZ deconz:onofflight:05bad9f49a:54ef441001642ecd01)
// Jede volle Stunde fuer 20 Sekunden EIN, solange das Buderus-Warmwasser
// im Tagbetrieb ist. Der Zeitpunkt des Tagendes (derzeit 22:00) gehoert dazu,
// damit der Eimer vor der Nacht noch einmal leer gepumpt wird.
//
// Tagbetrieb-Zeitfenster kommt aus km200:dhwCircuit:a5e0a16756:dhw1-switchprogram:
//   on  = Minuten seit Mitternacht, ab dann Tagbetrieb
//   off = Minuten seit Mitternacht, ab dann Nacht/Aus
// Zusaetzlich muss die Warmwasser-Betriebsart nicht auf AUS stehen
// (Buderusdhw1_operationMode). Die Schaltprogramm-Items werden nur gelesen.
//
// Ob die Heizung wirklich „an“ ist (moduliert), wird nicht ueber operationMode
// entschieden, sondern ueber den Vorlauf:
//   km200:heatingCircuit:a5e0a16756:hc1 → actualSupplyTemperature
// Schwellwert VORLAUF_MIN_C (25 °C): darunter kein Puls.

const { rules, triggers, items, actions, time, cache } = require('openhab');

const LOG = 'Heizungskeller';
const ITEM_SCHALTER = 'Heizungskeller_Schalter';
const ITEM_EIN = 'Buderus_dhw1_switch_program_on';
const ITEM_AUS = 'Buderus_dhw1_switch_program_off';
const ITEM_ZYKLEN = 'Buderus_dhw1_switch_program_cycles';
const ITEM_WOCHENTAG = 'Buderus_dhw1_switch_program_weekday';
const ITEM_BETRIEB = 'Buderusdhw1_operationMode';
// Channel: km200:heatingCircuit:a5e0a16756:hc1:actualSupplyTemperature
const ITEM_VORLAUF = 'Buderushc1_actualSupplyTemperature';
const VORLAUF_MIN_C = 25;
const PULS_SEKUNDEN = 20;
const CACHE_KEY = 'heizungskeller.pulsAus';

const cacheStore = cache.shared;

// Nach einem Skript-Reload keinen haengen gebliebenen Puls weiterlaufen lassen.
const alterTimer = cacheStore.get(CACHE_KEY);
if (alterTimer) {
  try { alterTimer.cancel(); } catch (e) { /* bereits beendet */ }
  cacheStore.remove(CACHE_KEY);
  try {
    items.getItem(ITEM_SCHALTER).sendCommand('OFF');
  } catch (e) { /* Item beim Laden noch nicht da */ }
}

function zahl(itemName) {
  const item = items.getItem(itemName);
  if (!item || item.state === null || item.state === undefined) return null;
  const text = item.state.toString();
  if (text === 'NULL' || text === 'UNDEF' || text === '') return null;
  const wert = parseFloat(text);
  return Number.isFinite(wert) ? wert : null;
}

function uhrzeit(minuten) {
  const gesamt = ((Math.floor(minuten) % 1440) + 1440) % 1440;
  const stunde = Math.floor(gesamt / 60);
  const minute = gesamt % 60;
  return String(stunde).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
}

// ein < aus: Fenster am selben Tag. ein > aus: Fenster ueber Mitternacht.
// Das Tagende (aus) gehoert dazu: um diese Uhrzeit laeuft die Pumpe ein letztes Mal,
// damit der Eimer fuer die Nacht leer ist.
function imTagbetrieb(jetzt, ein, aus) {
  if (ein === aus) return false;
  if (ein < aus) return jetzt >= ein && jetzt <= aus;
  return jetzt >= ein || jetzt <= aus;
}

function betriebAus() {
  const text = items.getItem(ITEM_BETRIEB).state.toString().trim().toLowerCase();
  return text === 'off' || text === 'aus';
}

/** Heizung gilt als aktiv, wenn der Vorlauf die Schwelltemperatur erreicht/ueberschreitet. */
function heizungAktivPerVorlauf() {
  const vorlauf = zahl(ITEM_VORLAUF);
  if (vorlauf === null) {
    console.warn(LOG + ': Vorlauf ' + ITEM_VORLAUF + ' nicht lesbar (NULL/UNDEF), kein Puls');
    return false;
  }
  if (vorlauf < VORLAUF_MIN_C) {
    console.info(LOG + ': Vorlauf ' + vorlauf.toFixed(1) + ' °C < ' + VORLAUF_MIN_C + ' °C, Heizung nicht aktiv, kein Puls');
    return false;
  }
  console.debug(LOG + ': Vorlauf ' + vorlauf.toFixed(1) + ' °C >= ' + VORLAUF_MIN_C + ' °C, Heizung aktiv');
  return true;
}

function pulsStarten() {
  const schalter = items.getItem(ITEM_SCHALTER);
  const laufend = cacheStore.get(CACHE_KEY);
  if (laufend) {
    try { laufend.cancel(); } catch (e) { /* bereits beendet */ }
  }
  schalter.sendCommand('ON');
  console.info(LOG + ': Schalter EIN fuer ' + PULS_SEKUNDEN + ' Sekunden');
  const timer = actions.ScriptExecution.createTimer(time.ZonedDateTime.now().plusSeconds(PULS_SEKUNDEN), () => {
    cacheStore.remove(CACHE_KEY);
    items.getItem(ITEM_SCHALTER).sendCommand('OFF');
    console.info(LOG + ': Schalter wieder AUS');
  });
  cacheStore.put(CACHE_KEY, timer);
}

rules.JSRule({
  name: 'Heizungskeller stuendlich 20 Sekunden im Buderus-Tagbetrieb',
  description: 'Schaltet den Kellerstecker jede volle Stunde fuer 20 Sekunden ein, solange WW im Tagbetrieb ist und der Heizkreis-Vorlauf mindestens 25 °C hat (modulierte Heizung aktiv), inklusive des letzten Laufs zum Tagende.',
  tags: ['Buderus', 'Heizungskeller'],
  triggers: [
    triggers.GenericCronTrigger('0 0 * * * ?')
  ],
  execute: () => {
    console.debug(LOG + ': === CRON-TRIGGER AUSGELOEST ===');

    if (betriebAus()) {
      console.info(LOG + ': Warmwasser ist AUS, kein Puls');
      return;
    }
    console.debug(LOG + ': Warmwasser ist AN');

    if (!heizungAktivPerVorlauf()) {
      return;
    }

    const ein = zahl(ITEM_EIN);
    const aus = zahl(ITEM_AUS);
    console.debug(LOG + ': ein=' + ein + ', aus=' + aus);

    if (ein === null || aus === null) {
      console.warn(LOG + ': Schaltprogramm noch ohne Zeit (on/off NULL), kein Puls');
      return;
    }

    const zyklen = zahl(ITEM_ZYKLEN);
    if (zyklen !== null && zyklen > 1) {
      console.warn(LOG + ': Warmwasserprogramm hat ' + zyklen + ' Zyklen, ausgewertet wird nur der aktuell gemeldete Zyklus');
    }

    const now = new Date();
    const minuten = now.getHours() * 60 + now.getMinutes();
    const wochentag = items.getItem(ITEM_WOCHENTAG).state.toString();
    const fenster = uhrzeit(ein) + '–' + uhrzeit(aus);

    console.debug(LOG + ': Vergleich: jetzt=' + minuten + ' (' + uhrzeit(minuten) + ') vs Fenster ' + fenster);

    if (!imTagbetrieb(minuten, ein, aus)) {
      console.info(LOG + ': ' + uhrzeit(minuten) + ' ausserhalb Tagbetrieb ' + fenster + ' (' + wochentag + '), kein Puls');
      return;
    }

    const letzterLauf = minuten === aus;
    console.info(LOG + ': ' + uhrzeit(minuten) + (letzterLauf
      ? ' letzter Lauf zum Tagende ' + fenster + ', Eimer fuer die Nacht leeren'
      : ' im Tagbetrieb ' + fenster) + ' (' + wochentag + ')');
    pulsStarten();
  }
});

console.info(LOG + ': Regel geladen, Puls jede volle Stunde fuer ' + PULS_SEKUNDEN + ' Sekunden bei Vorlauf>=' + VORLAUF_MIN_C + ' °C im WW-Tagbetrieb');
