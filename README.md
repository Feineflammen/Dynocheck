# DynoCheck

Kleiner Drehmoment-Prüfstand für Schrittmotoren und Servos. Eine Wägezelle sitzt auf einem 2020-Aluprofil, ein ESP32-C3 liest sie über einen HX711 aus und zeigt Last und Peak auf einem 16×2-LCD. Über USB gehen die Werte live an eine Web-App oder ein PC-Programm, die daraus mit dem Hebelarm das Drehmoment berechnen, aufzeichnen und als CSV exportieren.

> [!IMPORTANT]
> **Komplett mit KI erstellt.** Firmware, Web-App, PC-Programm, das Gehäuse (Konstruktion und STL-Dateien) und diese README wurden vollständig von KI geschrieben bzw. konstruiert. Von mir stammen die Anforderungen, der Aufbau, das Testen und die Nacharbeit. Bitte entsprechend kritisch prüfen, bevor du etwas übernimmst.

![DynoCheck im Gehäuse](bilder/geraet.jpg)

<img src="bilder/app.jpg" alt="Web-App DynoCheck Pro mit Kraftkurve" width="300">

## Web-App

**[feineflammen.de/apps/dynocheck](https://feineflammen.de/apps/dynocheck/)** – ohne Installation im Browser, lässt sich als App installieren (PWA).

- Android: Chrome (WebUSB)
- PC: Chrome oder Edge (Web Serial)
- Live-Last in kg, Drehmoment in Nm, Peak
- Aufzeichnung mit Auto-Start, CSV-Export, Vergleichskurven
- Service-Modus: Hebelarm, Kalibrierfaktor und Auslöseschwelle im ESP speichern

Der Quellcode liegt in [`dynocheck/`](dynocheck/).

## Teile

| Teil | Hinweis |
|------|---------|
| ESP32-C3 SuperMini | nackt, ohne Zusatzplatine |
| HX711-Modul | grüne Platine 34,3 × 20,7 mm, Stiftleisten abgelötet |
| Wägezelle (Biegebalken) | 80 × 12,6 × 12,6 mm |
| LCD 1602 mit I2C-Modul (PCF8574) | Adresse 0x27, sonst 0x3F |
| Taster 12 mm | schließt gegen GND |
| Aluprofil 2020 | Wägezelle mittig oben, festes Ende 118 mm vom Profilende |
| Gehäuse | 2 Druckteile, siehe unten |

## Verdrahtung

| ESP32-C3 | an |
|----------|----|
| GPIO2 | HX711 DT (DOUT) |
| GPIO3 | HX711 SCK |
| GPIO7 | Taster, andere Seite an GND (interner Pull-up) |
| GPIO8 | LCD SDA |
| GPIO9 | LCD SCL |

GPIO2, GPIO8 und GPIO9 sind Strapping-Pins des ESP32-C3. GPIO8/9 liegen über die I2C-Pull-ups beim Start auf High, GPIO2 (HX711 DOUT) ebenfalls – mit dieser Belegung startet der ESP sauber. GPIO18/19 (USB) und GPIO12–17 (Flash) sind nicht frei.

## Firmware

Sketch: [`esp/esp.ino`](esp/esp.ino), Arduino IDE mit ESP32-Boardpaket.

- Board: *ESP32C3 Dev Module*, **USB CDC On Boot: Enabled** (sonst kommt über USB nichts an)
- Bibliotheken: siehe [Verwendete Bibliotheken](#verwendete-bibliotheken)
- Baudrate 115200

### Bedienung am Gerät

| Aktion | Wirkung |
|--------|---------|
| Einschalten | automatische Tara |
| Taster kurz | Tara |
| Taster > 2 s | Peak zurücksetzen |
| Taster beim Einschalten gedrückt halten | Service-Modus (Einstellungen per App oder PC-Programm) |

Hebelarm (Standard 125 mm), Kalibrierfaktor und Auslöseschwelle werden im Flash gespeichert.

### Protokoll (USB-Seriell)

Messbetrieb, eine Zeile pro Messwert:

```
$<id>;<status>;<kg>;<peak_kg>;<nm>*00
```

Befehle an den ESP: `#TARA`, `#RST` (Peak zurücksetzen).

Service-Modus: Der ESP sendet alle 500 ms `#WELCOME;<SN>;<Modell>;<Hebelarm_mm>;<Kalibrierfaktor>;<Trigger_Nm>*00`. Speichern mit `#SET_ALL;<Hebelarm_mm>;<Kalibrierfaktor>;<Trigger_Nm>`, Antwort `#ACK_SAVE` oder `#NAK_SAVE`. `#EXIT` startet neu.

## PC-Programm

[`main.py`](main.py) – dieselben Funktionen wie die Web-App als Desktop-Programm (PyQt6), findet den ESP automatisch.

```
pip install pyserial pyqtgraph PyQt6
python main.py
```

Als Windows-EXE bauen: `pyinstaller DynoCheck_Pro.spec`. Das Icon erzeugt `icon convertierer.py` aus `dyno_icon.png`.

## Gehäuse

[`1_Gehaeuse_V5.stl`](1_Gehaeuse_V5.stl) und [`2_Deckel_V5.stl`](2_Deckel_V5.stl) – PETG, ohne Schrauben und Kleber.

> [!WARNING]
> **Passt nicht auf Anhieb.** Das Gehäuse wurde von KI konstruiert und nicht vorab probegedruckt. Bei mir musste nach dem Druck an einigen Stellen nachgearbeitet werden (Material wegnehmen), bis Platinen, Deckel und Profil gepasst haben. Feile, Cutter oder Schleifpapier bereitlegen. Toleranzen hängen außerdem von Drucker, Material und Profil ab.

![Querschnitte des Gehäuses](bilder/gehaeuse-querschnitt.png)

- Das Gehäuse wird vom Profilende aufgeschoben. Rastnasen laufen in beiden Seitennuten, ein Arm ist 0,25 mm vorgespannt und zieht das Gehäuse auf die Profiloberseite.
- Das Display sitzt mit 45° direkt auf der Profilkante. Dahinter liegen das I2C-Modul, der ESP an der Front und der HX711 stehend in der linken Seitenkammer.
- Eine schmale Haube deckt die Mitte der Wägezelle und das Kabel ab, rundum 1 mm Luft. Die letzten 31 mm der Wägezelle bleiben frei.
- Der Stirndeckel trägt USB-Buchse und Taster und steckt mit einem Zapfen in der Mittelbohrung des Profils.
- Maße: Querschnitt 44 × 49 mm, Länge 167 mm ab Profilende plus 2,4 mm Deckel.

**Drucken:** Gehäuse stehend auf dem Haubenende, Deckel flach, beides ohne Stützen.

**Zusammenbau:**

1. Alle Kabel direkt anlöten (keine Dupont-Stecker).
2. Kontrast am I2C-Modul einstellen – danach kommt man nicht mehr dran.
3. LCD, HX711 und ESP vom Deckelende einschieben.
4. Gehäuse aufs Profil schieben.
5. Deckel mit Taster aufdrücken.

## Verwendete Bibliotheken

Nicht im Repo enthalten, werden beim Bauen selbst installiert.

| Bibliothek | Version | Lizenz | Wofür |
|------------|---------|--------|-------|
| [HX711](https://github.com/RobTillaart/HX711) von Rob Tillaart | 0.6.6 | MIT | Firmware: Wägezelle auslesen |
| [LiquidCrystal_I2C](https://github.com/markub3327/LiquidCrystal_I2C) von Martin Kubovčík (basiert auf Frank de Brabander) | | MIT | Firmware: LCD über I2C |
| Arduino-Core für ESP32 (Wire, Preferences) | | LGPL-2.1 | Firmware |
| [PyQt6](https://www.riverbankcomputing.com/software/pyqt/) | | GPL-3.0 | PC-Programm: Oberfläche |
| [pyqtgraph](https://github.com/pyqtgraph/pyqtgraph) | | MIT | PC-Programm: Diagramm |
| [pySerial](https://github.com/pyserial/pyserial) | | BSD-3-Clause | PC-Programm: USB-Seriell |

Die Web-App kommt ohne fremde Bibliotheken aus.

## Lizenz

[GPL-3.0](LICENSE) – passt zu PyQt6, das selbst unter GPL-3.0 steht.
