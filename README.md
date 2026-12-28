![Logo](admin/energiemanager.png)
# ioBroker.energiemanager

**Tests:** ![Test and Release](https://github.com/Kondi90/ioBroker.energiemanager/workflows/Test%20and%20Release/badge.svg)

## Energiemanager (PV-Überschuss) für ioBroker

Verteilt PV-Überschuss nach Priorität auf frei konfigurierbare Verbraucher.

## Wie er entscheidet

1. **Budget** = Einspeisung laut Zähler + Leistung der Verbraucher, die der Adapter gerade selbst eingeschaltet hat − Reserve.
2. Verbraucher mit `automatik = true` und `freigabe = true` bekommen das Budget **nach Priorität**. Die Priorität ist die Reihenfolge in der Admin-Tabelle: Die oberste Zeile hat Vorrang. Mit den Pfeilen am Zeilenende verschiebst du Verbraucher nach oben oder unten.
3. Passt ein Verbraucher mit höherer Priorität ins Budget, wird ein kleinerer dafür **verdrängt**.
   Beispiel: Heizlüfter (1000 W) läuft, Einspeisung 1200 W, also Budget 2200 W, und der Heizstab (2000 W) passt. Dann geht der Heizlüfter aus und der Heizstab an. Ausgeschaltet wird immer zuerst, eingeschaltet danach.
4. **Einschaltverzögerung**: Der Überschuss muss so lange reichen, bevor eingeschaltet wird.
   **Ausschaltverzögerung**: Fehlt der Überschuss, wird erst nach dieser Zeit ausgeschaltet. Bei Verdrängung oder fehlender Freigabe wird sofort ausgeschaltet.
   **Einschalt-Reserve** (Standard 100 W): Ein ausgeschaltetes Gerät braucht so viel mehr Überschuss als seine Leistung, ein laufendes darf bis zur Toleranz aus dem Netz ziehen. Dieser Abstand (Hysterese) verhindert Hin- und Herschalten am Schwellpunkt. In der Tabelle kannst du pro Gerät eine eigene Reserve eintragen (leer = allgemeiner Wert), z. B. 20 W fürs Handy und 300 W für den Heizstab.
   **Glättung** (Standard 60 s): Der Adapter rechnet mit dem Mittelwert des Zählers über diese Zeit statt mit dem letzten Einzelwert. 0 = aus.
5. **Mindestlaufzeit und Mindestpause** pro Gerät verhindern schnelles Takten. Fehlt die Freigabe, schaltet das Gerät trotzdem sofort aus.
6. **Batterie (optional, Reiter „Batterie“)**: Entladung zieht der Adapter immer vom Budget ab, damit Verbraucher nicht aus der Batterie laufen. Ladeleistung zählt nur dann als Überschuss, wenn „Verbraucher zuerst“ gewählt ist und der Ladestand den Mindest-SoC erreicht hat.
7. Kommt länger kein Zählerwert (einstellbar), werden alle Automatik-Verbraucher ausgeschaltet.

## Datenpunkte

| Datenpunkt | Bedeutung |
|---|---|
| `ueberschuss` | Einspeisung in W (positiv = Einspeisung) |
| `verfuegbar` | Verteilbares Budget in W |
| `rest` | Was nach der Verteilung übrig bleibt |
| `verteilt` | Summe der Leistung aller vom Adapter eingeschalteten Verbraucher (W) |
| `anzahlAktiv` | Anzahl der vom Adapter eingeschalteten Verbraucher |
| `uebersicht` | Alle Verbraucher als JSON (Name, Priorität, Leistung, an/aus, Grund, Laufzeit) – z. B. für ein JSON-Table-Widget in der VIS |
| `verbraucher.<name>.automatik` | **Du**: Soll der Adapter das Gerät steuern? Beim Ausschalten schaltet er das Gerät einmal aus, danach fasst er es nicht mehr an. |
| `verbraucher.<name>.freigabe` | **Deine Scripts**: Sind die Bedingungen erfüllt (Wasser kalt, anwesend, Laufzeit übrig …)? Bei `false` wird das Gerät sofort ausgeschaltet (auch während der Mindestlaufzeit). |
| `verbraucher.<name>.anforderung` | **Du/Scripts**: Sofort einschalten, unabhängig von Überschuss und Freigabe (z. B. Saugroboter an trüben Tagen). Beim Wechsel auf `false` wird das Gerät ausgeschaltet; danach darf der Überschuss es wieder einschalten (mit Einschaltverzögerung und Mindestpause). |
| `verbraucher.<name>.anforderungMinuten` | **Du/Scripts**: Anforderung für X Minuten, z. B. `60`. Der Adapter setzt `anforderung` auf `true` und beendet sie nach Ablauf selbst – auch nach einem Neustart von ioBroker oder des Scripts. `0` beendet die Anforderung sofort. |
| `verbraucher.<name>.anforderungBis` | Endzeit der zeitgesteuerten Anforderung (Zeitstempel, 0 = keine) |
| `verbraucher.<name>.maxLaufzeitHeute` | **Du/Scripts**: Max. Laufzeit pro Tag in Minuten (0 = unbegrenzt). Startwert aus der Tabelle, per Script/VIS änderbar, wirkt sofort. |
| `verbraucher.<name>.aktiv` | Vom Adapter eingeschaltet |
| `verbraucher.<name>.grund` | Warum das Gerät an oder aus ist (z. B. „offline“, wenn der Online-DP false ist) |
| `verbraucher.<name>.letzteAktion` | Letzte Schaltaktion des Adapters für dieses Gerät, z. B. „28.12. 14:05 AUS (Automatik ausgeschaltet)“ |
| `verbraucher.<name>.status` | Status als Zahl für die VIS: 0 Automatik aus, 1 läuft (Überschuss), 2 wartet auf Überschuss, 3 offline, 4 niemand zu Hause, 5 Tageslimit erreicht, 6 keine Freigabe, 7 läuft (Anforderung) |
| `verbraucher.<name>.leistungAktuell` | Aktuelle Leistung (gemessen, sonst laut Konfiguration), 0 wenn aus |
| `verbraucher.<name>.laufzeitHeute` | Laufzeit heute in Sekunden |
| `verbraucher.<name>.einschaltungenHeute` | Wie oft heute eingeschaltet |
| `verbraucher.<name>.leistung` / `.prioritaet` | Werte aus der Konfiguration |

`<name>` wird aus dem Namen in der Tabelle gebildet, z. B. „Heizlüfter“ wird zu `heizluefter`.

Alle Datenpunkte haben passende ioBroker-Rollen (`switch.mode.auto`, `switch.enable`, `indicator.working`, `value.power` …), sodass VIS, Material Design Widgets oder der Geräte-Manager sie direkt richtig darstellen. `automatik` kannst du als Schalter in die VIS legen.

## Online-Datenpunkt

Optionale Spalte in der Tabelle, z. B. `alias.0.Steckdosen.Steckdose_5.alive`. Ist der Wert `false`, wird das Gerät übersprungen (auch bei `anforderung`), reserviert kein Budget, und `grund` zeigt „offline“. Sobald es wieder online ist, entscheidet der Adapter normal weiter. Die Automatik bleibt dabei an, das Gerät wird nur pausiert.

## Anwesenheit

Unter **Allgemein** kannst du einen Anwesenheits-Datenpunkt wählen (`true` = jemand zu Hause), z. B. `0_userdata.0.Anwesenheit.Anwesenheit`. Geräte mit Haken **Nur anwesend** in der Tabelle laufen per Überschuss nur, wenn jemand zu Hause ist. Sonst werden sie pausiert, und `grund` zeigt „niemand zu Hause“. Die Automatik bleibt an. Eine Anforderung läuft trotzdem, weil sie bewusst gesetzt wird. Geräte ohne Haken ignorieren die Anwesenheit.

## Anforderung (z. B. Saugroboter an trüben Tagen)

`anforderung = true` schaltet den Verbraucher sofort ein, unabhängig von Überschuss und Freigabe. Wechselt sie auf `false`, schaltet der Adapter das Gerät aus. Danach darf die Überschusslogik es normal wieder einschalten.
Für Geräte, die nicht hart ausgeschaltet werden dürfen (Saugroboter), lässt dein Script `anforderung` so lange auf `true`, bis das Gerät wieder in der Station ist.

**Mit Dauer:** Schreib die Minuten in `anforderungMinuten` (z. B. 120 für den E-Scooter). Der Adapter merkt sich die Endzeit in `anforderungBis` und beendet die Anforderung selbst. Das übersteht Neustarts, anders als eine Verzögerung im Script. Wird `anforderung` direkt auf `true` gesetzt, läuft sie ohne Ende wie bisher.

## Max. Laufzeit pro Tag

Optionale Spalte in der Tabelle (Minuten). Ist `laufzeitHeute` erreicht, schaltet der Adapter das Gerät aus und gibt es bis Mitternacht nicht mehr frei. Auch eine laufende Anforderung wird dann beendet, außer bei Geräten mit Haken **Anforderung trotz Tageslimit** (z. B. Bad-Entfeuchter nach dem Duschen). Dort läuft eine Anforderung weiter bzw. startet trotzdem, nur die Überschuss-Automatik bleibt am Limit gesperrt. Leer oder 0 = unbegrenzt, alles wie bisher.

Der Wert landet in `verbraucher.<name>.maxLaufzeitHeute` (Minuten). Den kannst du per Script oder VIS ändern, er wirkt sofort und bleibt auch nach einem Neustart erhalten. Änderst du später den Wert in der Tabelle, gilt wieder der Tabellenwert.

`automatik = false` bedeutet dagegen: Der Adapter fasst das Gerät gar nicht an.

## Beispiel-Scripts (Blockly)

Im Ordner `examples/` liegen Blockly-Scripts, die zeigen, wie die gerätespezifische Logik mit dem Adapter zusammenspielt. Importieren über den Script-Editor (Blockly → Importieren).

| Datei | Was das Script macht |
|---|---|
| `heizstab-freigabe.xml` | Freigabe für den Heizstab über Ist-/Solltemperatur mit Hysterese |
| `luftentfeuchter.xml` | Keller-Entfeuchter: Freigabe (Fehler, Anwesenheit, Tageslaufzeit), Werte beim Einschalten setzen |
| `luftentfeuchter-bad.xml` | Bad-Entfeuchter: wie Keller, dazu `anforderung` → 60 min per `anforderungMinuten` |
| `e-scooter.xml` | `anforderung` ohne Dauer → 120 min per `anforderungMinuten` |
| `telefon-laden.xml` | Um 13 Uhr Anforderung, falls noch keine 150 min geladen (Tageslimit in der Tabelle) |
| `staubsauger.xml` | Anforderung beim Saugen oder Akku unter 30 %, sonst Laden nur bei Überschuss |
| `whirlpool.xml` | Hilfs-DP `EM_Ein` → FILTER/HEAT in der richtigen Reihenfolge, Urlaubsmodus nur Filter (max. 3 h/Tag) |

Grundregel: Der Adapter schaltet nur Ein/Aus nach Überschuss und Priorität. Bedingungen wie Temperatur, Anwesenheit oder Laufzeitgrenzen setzen deine Scripts über `freigabe`. „Muss jetzt laufen“ setzen sie über `anforderung` bzw. `anforderungMinuten`.

## Installation

### Variante A: lokal, ohne GitHub
Im Projektordner `npm pack` ausführen (oder die mitgelieferte `.tgz` nehmen) und die Datei `iobroker.energiemanager-<version>.tgz` auf den ioBroker-Rechner kopieren (z. B. mit WinSCP nach `/tmp`). Dann per SSH:

```bash
cd /opt/iobroker
npm install /tmp/iobroker.energiemanager-<version>.tgz
iobroker upload energiemanager
iobroker add energiemanager
```

Für ein Update: neue `.tgz` kopieren, dieselben `npm install` und `iobroker upload` Befehle ausführen und dann `iobroker restart energiemanager`.

### Variante B: GitHub
Bei einem **öffentlichen** Repo (Repo-Name `ioBroker.energiemanager`): Admin → Adapter → Installieren aus eigener URL → Reiter „Benutzerdefiniert“, dort die Repo-URL eintragen.
Ein **privates** Repo geht nur, wenn auf dem ioBroker-Rechner ein Git-Login für den Benutzer `iobroker` eingerichtet ist. Deshalb ist Variante A bei privatem Code einfacher.

## Entwicklung

| Befehl | Zweck |
|---|---|
| `npm install` | Abhängigkeiten installieren |
| `npm test` | Unit-Tests und Paketprüfung |
| `npm run test:integration` | Startet den Adapter in einer echten ioBroker-Testinstanz |
| `npm run lint` / `npm run check` | ESLint und Typprüfung |
| `npm run translate` | Admin-Texte in alle Sprachen übersetzen |
| `npm run release patch` | Neue Version erstellen (Changelog, Tag, GitHub-Release) |

## Changelog
<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->
### 0.10.2 (2026-12-28)
* (Dominik) Fix: `info.connection` geht beim Stoppen des Adapters auf `false`
* (Dominik) Aufgeräumt: doppelte Abfragen beim Start, alte Übergangslogik (`stufe`, `maxLaufzeitHeute` vor 0.7.0) und ungenutzte Reste entfernt

### 0.10.1 (2026-12-28)
* (Dominik) Allgemeiner Datenpunkt `letzteAktion` entfernt (wird beim Start gelöscht), ersetzt durch `verbraucher.<name>.letzteAktion`

### 0.10.0 (2026-12-28)
* (Dominik) Fix: Gerät konnte sofort wieder eingeschaltet werden und weiterlaufen, wenn `automatik` genau während einer Auswertung ausgeschaltet wurde
* (Dominik) Neuer Datenpunkt `letzteAktion` pro Gerät (mit Datum und Uhrzeit)

### 0.9.1 (2026-12-16)
* (Dominik) Fix: Gerät ging direkt nach dem Einschalten wieder aus, wenn der Leistungs-Datenpunkt verzögert (noch 0 W) kam. In der ersten Minute nach dem Einschalten zählt mindestens die eingetragene Leistung
* (Dominik) Glättung: gespeicherte Zählerwerte werden beim eigenen Ein-/Ausschalten um die Geräteleistung korrigiert (kein Doppelzählen)

### 0.9.0 (2026-12-16)
* (Dominik) Anwesenheits-Datenpunkt (Allgemein) und Haken „Nur anwesend“ pro Gerät
* (Dominik) Neuer Datenpunkt `status` pro Gerät (Zahl mit Klartext) für die VIS

### 0.8.1 (2026-12-12)
* (Dominik) Verbraucher-Tabelle kompakter: kurze Spaltenköpfe mit Erklärung als Tooltip, Breiten zusammen 100 %

### 0.8.0 (2026-12-11)
* (Dominik) Neuer Haken pro Gerät „Anforderung trotz Tageslimit“

### 0.7.0 (2026-12-10)
* (Dominik) `maxLaufzeitHeute` ist jetzt in Minuten und per Script/VIS änderbar (Startwert aus der Tabelle)

### 0.6.2 (2026-12-10)
* (Dominik) Datenpunkt `stufe` entfernt (wird beim Start gelöscht)

### 0.6.1 (2026-12-10)
* (Dominik) Aufgeräumt: Rückfall auf alte Minuten-Spalten aus 0.1.0 entfernt, README (Badges, Beispiel-Scripts), Lint-Warnungen

### 0.6.0 (2026-12-10)
* (Dominik) Einschalt-Reserve optional pro Gerät in der Tabelle

### 0.5.0 (2026-12-10)
* (Dominik) Schutz gegen häufiges Schalten: Einschalt-Reserve (Hysterese) und Glättung des Überschusses
* (Dominik) Anforderung wegnehmen setzt auch `anforderungMinuten` und `anforderungBis` zurück

### 0.4.0 (2026-12-06)
* (Dominik) Neuer Datenpunkt `anforderungMinuten`: Anforderung mit Dauer, endet von selbst (übersteht Neustarts)
* (Dominik) Neue Spalte „Max. Laufzeit pro Tag“: Tageslimit pro Verbraucher

### 0.3.0 (2026-12-04)
* (Dominik) Optionale Spalte Online-Datenpunkt: ausgesteckte/offline Geräte werden übersprungen
* (Dominik) Wird `automatik` oder `anforderung` ausgeschaltet, schaltet der Adapter das Gerät einmal aus

### 0.2.0 (2026-12-04)
* (Dominik) Neuer Datenpunkt `anforderung` pro Verbraucher: sofort einschalten unabhängig vom Überschuss

### 0.1.1 (2026-12-04)
* (Dominik) Laufzeit heute sowie Mindestlaufzeit und Mindestpause in Sekunden (alte Minuten-Werte werden beim ersten Start übernommen)

### 0.1.0 (2026-12-04)
* (Dominik) Erste Version: Überschussverteilung nach Priorität, Umschalten auf größere Verbraucher, Automatik- und Freigabe-Datenpunkte, VIS-Datenpunkte, optionale Batterie

## License
MIT License

Copyright (c) 2026 Dominik

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.