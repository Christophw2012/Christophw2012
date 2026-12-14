// Schalter Heizungskeller (deCONZ deconz:onofflight:05bad9f49a:54ef441001642ecd01)
// Jede volle Stunde fuer 20 Sekunden EIN, solange der Buderus-Heizkreis
// laut Schaltprogramm im Tagbetrieb ist. Der Zeitpunkt des Tagendes (night)
// gehoert dazu, damit der Eimer vor der Nacht noch einmal leer gepumpt wird.
//
// Heizkreis-Tagbetrieb aus km200:heatingCircuit:a5e0a16756:hc1-switchprogram:
//   Buderushc1switchprogram_day   = Minuten seit Mitternacht, ab dann Tag
//   Buderushc1switchprogram_night = Minuten seit Mitternacht, ab dann Nacht
// Die Schaltprogramm-Items werden nur gelesen.

const { rules, triggers, items, actions, time, cache } = require('openhab');

const LOG = 'Heizungskeller';
const ITEM_SCHALTER = 'Heizungskeller_Schalter';
const ITEM_TAG = 'Buderushc1switchprogram_day';
const ITEM_NACHT = 'Buderushc1switchprogram_night';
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

// tag < nacht: Fenster am selben Tag. tag > nacht: Fenster ueber Mitternacht.
// Das Tagende (nacht) gehoert dazu: um diese Uhrzeit laeuft die Pumpe ein letztes Mal,
// damit der Eimer fuer die Nacht leer ist.
function imTagbetrieb(jetzt, tag, nacht) {
  if (tag === nacht) return false;
  if (tag < nacht) return jetzt >= tag && jetzt <= nacht;
  return jetzt >= tag || jetzt <= nacht;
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
  description: 'Schaltet den Kellerstecker jede volle Stunde fuer 20 Sekunden ein, solange das Heizkreis-Schaltprogramm (day/night) im Tagbetrieb ist, inklusive des letzten Laufs zum Tagende.',
  tags: ['Buderus', 'Heizungskeller'],
  triggers: [
    triggers.GenericCronTrigger('0 0 * * * ?')
  ],
  execute: () => {
    console.debug(LOG + ': === CRON-TRIGGER AUSGELOEST ===');

    const tag = zahl(ITEM_TAG);
    const nacht = zahl(ITEM_NACHT);
    console.debug(LOG + ': day=' + tag + ', night=' + nacht);

    if (tag === null || nacht === null) {
      console.warn(LOG + ': HC1-Schaltprogramm day/night noch ohne Zeit (NULL), kein Puls');
      return;
    }

    const now = new Date();
    const minuten = now.getHours() * 60 + now.getMinutes();
    const fenster = uhrzeit(tag) + '–' + uhrzeit(nacht);

    console.debug(LOG + ': Vergleich: jetzt=' + minuten + ' (' + uhrzeit(minuten) + ') vs Fenster ' + fenster);

    if (!imTagbetrieb(minuten, tag, nacht)) {
      console.info(LOG + ': ' + uhrzeit(minuten) + ' ausserhalb Heizkreis-Tagbetrieb ' + fenster + ', kein Puls');
      return;
    }

    const letzterLauf = minuten === nacht;
    console.info(LOG + ': ' + uhrzeit(minuten) + (letzterLauf
      ? ' letzter Lauf zum Tagende ' + fenster + ', Eimer fuer die Nacht leeren'
      : ' im Heizkreis-Tagbetrieb ' + fenster));
    pulsStarten();
  }
});

console.info(LOG + ': Regel geladen, Puls jede volle Stunde fuer ' + PULS_SEKUNDEN + ' Sekunden im HC1-Tagbetrieb (day/night)');
