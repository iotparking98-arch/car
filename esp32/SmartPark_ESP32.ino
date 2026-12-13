/*
 * SmartPark IoT — ESP32 Firmware
 * Hardware:
 *  - 2x Servo Motors (Entry Gate & Exit Gate) -> ESP32Servo library
 *  - 8x IR Sensors (Slots A1-A4, B1-B4)
 *  - 1x Ultrasonic Sensor (HC-SR04 at Entrance, triggers < 30 cm)
 *  - 1x Green LED & 1x Red LED at Entrance (Green = Space Available, Red = Full)
 *  - 1x Piezo Buzzer (Distinct tones per stage from backend)
 *
 * Libraries required in Arduino IDE:
 *  - WiFi, HTTPClient (built-in for ESP32)
 *  - ESP32Servo (install via Library Manager)
 *  - ArduinoJson (install via Library Manager, v6 or v7)
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <ESP32Servo.h>
#include <ArduinoJson.h>

// ==================== 1. WIFI & SERVER CONFIG ====================
const char* WIFI_SSID     = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

// Use your Render URL (e.g. "https://your-app.onrender.com")
// or local PC IP (e.g. "http://192.168.1.100:3000")
const char* SERVER_URL    = "https://YOUR_RENDER_APP.onrender.com";

// ==================== 2. PIN DEFINITIONS ====================
// Ultrasonic Sensor (HC-SR04)
#define TRIG_PIN        5
#define ECHO_PIN        18

// Entrance Status LEDs
#define GREEN_LED_PIN   19
#define RED_LED_PIN     21

// Buzzer
#define BUZZER_PIN      22

// Servo Motors
#define ENTRY_SERVO_PIN 13
#define EXIT_SERVO_PIN  12
#define SERVO_CLOSED_ANGLE 0
#define SERVO_OPEN_ANGLE   90

// 8 IR Sensors (Slots A1..A4, B1..B4)
// Note: Avoid input-only pins if you need internal pullups; GPIOs below support INPUT_PULLUP.
const int IR_PINS[8] = {32, 33, 25, 26, 27, 14, 23, 4};

// Most IR obstacle sensors output LOW when an object/car is detected
#define IR_ACTIVE_LOW true

// ==================== 3. GLOBAL STATE ====================
Servo entryServo;
Servo exitServo;

int lastBuzzerSeq = 0;
unsigned long lastSyncMs = 0;
const unsigned long SYNC_INTERVAL_MS = 600; // Poll/send every 600ms

// ==================== 4. BUZZER PATTERNS ====================
void beepTone(int freq, int durationMs) {
  tone(BUZZER_PIN, freq, durationMs);
  delay(durationMs + 25);
  noTone(BUZZER_PIN);
}

void playBuzzerPattern(const String& pattern) {
  if (pattern == "ULTRASONIC_ALERT") {
    beepTone(880, 100);
    beepTone(880, 100);
  } else if (pattern == "ENTRY_OPEN") {
    beepTone(523, 100);
    beepTone(659, 100);
    beepTone(784, 160);
  } else if (pattern == "SLOT_PARKED") {
    beepTone(660, 140);
  } else if (pattern == "LOT_FULL") {
    beepTone(220, 200);
    beepTone(165, 280);
  } else if (pattern == "EXIT_PAID") {
    beepTone(523, 90);
    beepTone(659, 90);
    beepTone(784, 90);
    beepTone(1046, 220);
  } else if (pattern == "SERVO_TOGGLE") {
    beepTone(440, 80);
  }
}

// ==================== 5. SENSOR READERS ====================
int readUltrasonicCm() {
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);

  long duration = pulseIn(ECHO_PIN, HIGH, 25000); // 25ms timeout (~4m)
  if (duration == 0) return 200; // No echo = clear
  int cm = duration * 0.034 / 2;
  return constrain(cm, 2, 400);
}

void readIrSensors(bool occupied[8]) {
  for (int i = 0; i < 8; i++) {
    int val = digitalRead(IR_PINS[i]);
    occupied[i] = IR_ACTIVE_LOW ? (val == LOW) : (val == HIGH);
  }
}

// ==================== 6. SERVER SYNC ====================
void sendSensorsToServer(int distanceCm, bool occupied[8]) {
  if (WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;
  String url = String(SERVER_URL) + "/api/iot/sensors";
  http.begin(url);
  http.addHeader("Content-Type", "application/json");

  StaticJsonDocument<512> doc;
  doc["ultrasonicDistance"] = distanceCm;
  JsonArray arr = doc.createNestedArray("irSensors");
  for (int i = 0; i < 8; i++) {
    arr.add(occupied[i]);
  }

  String payload;
  serializeJson(doc, payload);
  int code = http.POST(payload);
  if (code > 0) {
    Serial.printf("[POST /api/iot/sensors] HTTP %d | Dist: %d cm\n", code, distanceCm);
  } else {
    Serial.printf("[POST /api/iot/sensors] Error: %s\n", http.errorToString(code).c_str());
  }
  http.end();
}

void fetchCommandsFromServer() {
  if (WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;
  String url = String(SERVER_URL) + "/api/iot/commands";
  http.begin(url);

  int code = http.GET();
  if (code == 200) {
    String body = http.getString();
    StaticJsonDocument<512> doc;
    DeserializationError err = deserializeJson(doc, body);
    if (!err) {
      String entryCmd = doc["entryServo"] | "CLOSED";
      String exitCmd  = doc["exitServo"]  | "CLOSED";
      bool isFull     = doc["isFull"]     | false;

      // 1. Control Entry & Exit Servos
      entryServo.write(entryCmd == "OPEN" ? SERVO_OPEN_ANGLE : SERVO_CLOSED_ANGLE);
      exitServo.write(exitCmd == "OPEN"   ? SERVO_OPEN_ANGLE : SERVO_CLOSED_ANGLE);

      // 2. Control Entrance Red / Green LEDs based on slot availability
      if (isFull) {
        digitalWrite(GREEN_LED_PIN, LOW);
        digitalWrite(RED_LED_PIN, HIGH);
      } else {
        digitalWrite(GREEN_LED_PIN, HIGH);
        digitalWrite(RED_LED_PIN, LOW);
      }

      // 3. Play Buzzer if backend triggered a new stage event
      int seq = doc["buzzer"]["seq"] | 0;
      String pattern = doc["buzzer"]["pattern"] | "NONE";
      if (seq > lastBuzzerSeq) {
        if (lastBuzzerSeq != 0) {
          playBuzzerPattern(pattern);
        }
        lastBuzzerSeq = seq;
      }
    }
  }
  http.end();
}

// ==================== 7. SETUP & LOOP ====================
void setup() {
  Serial.begin(115200);

  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  pinMode(GREEN_LED_PIN, OUTPUT);
  pinMode(RED_LED_PIN, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);

  for (int i = 0; i < 8; i++) {
    pinMode(IR_PINS[i], INPUT_PULLUP);
  }

  entryServo.attach(ENTRY_SERVO_PIN);
  exitServo.attach(EXIT_SERVO_PIN);
  entryServo.write(SERVO_CLOSED_ANGLE);
  exitServo.write(SERVO_CLOSED_ANGLE);

  // Default: Green ON until synced
  digitalWrite(GREEN_LED_PIN, HIGH);
  digitalWrite(RED_LED_PIN, LOW);

  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Connecting to WiFi");
  while (WiFi.status() != WL_CONNECTED) {
    delay(400);
    Serial.print(".");
  }
  Serial.println("\nWiFi Connected! IP: " + WiFi.localIP().toString());
  beepTone(880, 100);
}

void loop() {
  unsigned long now = millis();
  if (now - lastSyncMs >= SYNC_INTERVAL_MS) {
    lastSyncMs = now;

    int distCm = readUltrasonicCm();
    bool irOccupied[8];
    readIrSensors(irOccupied);

    // Local instant LED check before server response
    int occupiedCount = 0;
    for (int i = 0; i < 8; i++) {
      if (irOccupied[i]) occupiedCount++;
    }
    if (occupiedCount >= 8) {
      digitalWrite(GREEN_LED_PIN, LOW);
      digitalWrite(RED_LED_PIN, HIGH);
    } else {
      digitalWrite(GREEN_LED_PIN, HIGH);
      digitalWrite(RED_LED_PIN, LOW);
    }

    sendSensorsToServer(distCm, irOccupied);
    fetchCommandsFromServer();
  }
}
