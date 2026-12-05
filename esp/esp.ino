#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <Preferences.h>  // Für den Flash-Speicher
#include "HX711.h"

// --- PIN DEFINITIONEN (ESP32-C3) ---
// Strapping-Pins ESP32-C3: GPIO2, GPIO8, GPIO9 – hier alle drei belegt (DT, SDA, SCL).
//   GPIO8/GPIO9 liegen über die I2C-Pull-ups beim Start auf High (= normaler Start).
//   GPIO2 (HX711 DOUT) soll beim Start High sein. Start mit dieser Belegung geprüft: läuft.
// Nicht frei: GPIO18/19 (USB), GPIO12–17 (Flash)
const int DT_PIN = 2;
const int SCK_PIN = 3;
const int BUTTON_PIN = 7; // Active Low (GND)
const int SDA_PIN = 8;
const int SCL_PIN = 9;

// --- OBJEKTE ---
HX711 scale;
LiquidCrystal_I2C lcd(0x27, 16, 2); // Adresse ggf. prüfen (0x27 oder 0x3F)
Preferences preferences;

// --- KONFIGURATION (Default-Werte, werden überschrieben) ---
String deviceSN = "SN-001";
String deviceModel = "DYNO-PRO-C3";

float CALIBRATION_FACTOR = 100000.0;
float leverArmMM = 125.0;
float triggerNm = 0.20;

// --- LAUFZEIT VARIABLEN ---
bool inServiceMode = false;
uint8_t packetId = 0;
float currentKg = 0;
float maxKg = 0;
unsigned long lastDisplayUpdate = 0;

void setup() {
  Serial.begin(115200);

  // 1. Hardware Init
  Wire.begin(SDA_PIN, SCL_PIN);
  lcd.init();
  lcd.backlight();
  pinMode(BUTTON_PIN, INPUT_PULLUP);

  // 2. NVS SPEICHER LADEN
  preferences.begin("dyno", false); // Namespace "dyno", RW-Mode
  CALIBRATION_FACTOR = preferences.getFloat("cal", 100000.0);
  leverArmMM = preferences.getFloat("arm", 125.0);
  triggerNm = preferences.getFloat("trig", 0.20);
  
  // 3. HX711 Start
  scale.begin(DT_PIN, SCK_PIN);
  scale.set_scale(1.0); // Wir skalieren manuell

  // 4. MODUS ENTSCHEIDUNG
  lcd.setCursor(0, 0);
  lcd.print("Check Mode...");
  delay(500);

  if (digitalRead(BUTTON_PIN) == LOW) {
    // --- SERVICE MODUS STARTEN ---
    inServiceMode = true;
    lcd.clear();
    lcd.print("!! SERVICE !!");
    lcd.setCursor(0, 1);
    lcd.print("Waiting for PC");
  } else {
    // --- NORMALER MODUS STARTEN ---
    inServiceMode = false;
    lcd.clear();
    lcd.print("System Start...");
    
    // Auto-Tara beim Booten
    if (scale.wait_ready_timeout(2000)) {
      scale.tare(30);
      lcd.setCursor(0, 1);
      lcd.print("Tara OK.");
    } else {
      lcd.setCursor(0, 1);
      lcd.print("Sens Error!");
    }
    delay(800);
    lcd.clear();
  }
}

void loop() {
  
  // ============================================================
  // FALL A: SERVICE MODUS
  // ============================================================
  if (inServiceMode) {
    
    // 1. BEACON SENDEN (Alle 500ms) - Damit PC den Port findet
    static unsigned long lastHandshake = 0;
    if (millis() - lastHandshake > 500) {
       lastHandshake = millis();
       // Format: #WELCOME;[SN];[Model];[Arm];[K];[Trigger]*CSUM
       Serial.print("#WELCOME;");
       Serial.print(deviceSN); Serial.print(";");
       Serial.print(deviceModel); Serial.print(";");
       Serial.print(leverArmMM, 1); Serial.print(";");
       Serial.print(CALIBRATION_FACTOR, 1); Serial.print(";");
       Serial.print(triggerNm, 2); 
       Serial.println("*00");
    }

    // 2. BEFEHLE VERARBEITEN
    if (Serial.available()) {
      String cmd = Serial.readStringUntil('\n');
      cmd.trim();
      
      // -- Speichern --
      if (cmd.startsWith("#SET_ALL;")) {
        int p1 = cmd.indexOf(';');
        int p2 = cmd.indexOf(';', p1 + 1);
        int p3 = cmd.indexOf(';', p2 + 1);
        
        bool ok = false;
        if (p3 > 0) {
           float newArm = cmd.substring(p1+1, p2).toFloat();
           float newK = cmd.substring(p2+1, p3).toFloat();
           float newTrig = cmd.substring(p3+1).toFloat();
           
           // toFloat() liefert bei Unsinn 0 -> alles prüfen, nicht nur K
           if (newArm > 0.0 && newArm <= 2000.0 && newK > 1.0 && newTrig >= 0.0) {
             ok = true;
             preferences.putFloat("arm", newArm);
             preferences.putFloat("cal", newK);
             preferences.putFloat("trig", newTrig);
             
             // RAM Update (falls wir nicht rebooten würden)
             leverArmMM = newArm;
             CALIBRATION_FACTOR = newK;
             triggerNm = newTrig;
             
             lcd.setCursor(0, 1);
             lcd.print("SAVED TO FLASH! ");
             Serial.println("#ACK_SAVE");
           }
        }
        if (!ok) {
          lcd.setCursor(0, 1);
          lcd.print("WERTE UNGUELTIG ");
          Serial.println("#NAK_SAVE");  // PC weiss sofort, dass nichts gespeichert wurde
        }
      }
      
      // -- Reboot (Exit) --
      if (cmd.startsWith("#EXIT")) {
         lcd.clear();
         lcd.setCursor(0, 0);
         lcd.print("Rebooting...");
         delay(1000);
         ESP.restart(); // Soft-Reset durchführen
      }
    }
    return; // Loop hier verlassen
  }


  // ============================================================
  // FALL B: NORMALER MESS-BETRIEB
  // ============================================================
  
  // 1. FERNSTEUERUNG (PC -> ESP)
  if (Serial.available()) {
    char c = Serial.peek();
    if (c == '#') {
       String cmd = Serial.readStringUntil('\n');
       cmd.trim();
       
       if (cmd == "#RST") {
         maxKg = 0;
         lcd.setCursor(0, 1); lcd.print(">> PC RESET <<  ");
       }
       else if (cmd == "#TARA") {
         scale.tare(10);
         currentKg = 0;
         lcd.setCursor(0, 1); lcd.print(">> PC TARA <<   ");
       }
       
       delay(200); // UI Feedback
       lcd.setCursor(0, 1); lcd.print("                ");
    } else {
       Serial.read(); // Müll verwerfen
    }
  }

  // 2. MESSUNG & LOGIK
  if (scale.is_ready()) {
    // Berechnung: Rohwert / Kalibrierfaktor
    float rawScaled = scale.get_units(1) / CALIBRATION_FACTOR;

    // Deadzone (Rauschen um 0 entfernen)
    if (rawScaled > -0.005 && rawScaled < 0.005) {
      currentKg = 0.0;
    } else {
      currentKg = rawScaled;
    }

    // Peak Hold (Hardware-seitig)
    if (abs(currentKg) > abs(maxKg)) {
      maxKg = currentKg;
    }

    // Drehmoment Berechnung
    float torque = currentKg * (leverArmMM / 1000.0) * 9.81;
    
    // Daten senden: $ID;Status;Mass;Max;Torque
    Serial.print("$");
    Serial.print(packetId++);
    Serial.print(";0;"); 
    Serial.print(currentKg, 3);
    Serial.print(";");
    Serial.print(maxKg, 3);
    Serial.print(";");
    Serial.print(torque, 2);
    Serial.println("*00"); 
  }

  // 3. PHYSISCHER TASTER
  if (digitalRead(BUTTON_PIN) == LOW) {
    unsigned long pressTime = millis();
    bool longPress = false;
    
    // Warten bis losgelassen oder Zeit abgelaufen
    while (digitalRead(BUTTON_PIN) == LOW) {
      if (millis() - pressTime > 2000) {
        longPress = true;
        lcd.setCursor(0, 1); lcd.print(">> RESET MAX << ");
        break;
      }
    }

    if (longPress) {
      maxKg = 0; // Peak Reset
      while(digitalRead(BUTTON_PIN) == LOW); // Warten auf Loslassen
      delay(500);
      lcd.setCursor(0, 1); lcd.print("                ");
    } else {
      scale.tare(10); // Tara
      currentKg = 0; 
      lcd.setCursor(0, 1); lcd.print(">> TARA OK <<   ");
      delay(800);
      lcd.setCursor(0, 1); lcd.print("                ");
    }
  }

  // 4. DISPLAY UPDATE (gedrosselt auf 4Hz)
  if (millis() - lastDisplayUpdate > 250) {
    lcd.setCursor(0, 0);
    lcd.print("Load: ");
    if (currentKg >= 0) lcd.print(" ");
    lcd.print(currentKg, 2);
    lcd.print(" kg   ");

    // Zeile 2 nur überschreiben, wenn keine User-Info (Tara/Reset) ansteht
    if (digitalRead(BUTTON_PIN) == HIGH) {
      lcd.setCursor(0, 1);
      lcd.print("Peak: ");
      if (maxKg >= 0) lcd.print(" ");
      lcd.print(maxKg, 2);
      lcd.print(" kg   ");
    }
    lastDisplayUpdate = millis();
  }
}