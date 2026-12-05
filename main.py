import sys
import time
import csv
import os
import serial
import serial.tools.list_ports
import pyqtgraph as pg
from collections import deque
from datetime import datetime
from PyQt6.QtWidgets import (QApplication, QMainWindow, QVBoxLayout, QHBoxLayout, 
                             QWidget, QLabel, QFrame, QPushButton, 
                             QDialog, QFormLayout, QLineEdit, QMessageBox, QFileDialog,
                             QListWidget, QListWidgetItem, QAbstractItemView, QCheckBox)
from PyQt6.QtCore import QThread, pyqtSignal, Qt, QTimer
from PyQt6.QtGui import QColor

# ============================================================================
# 1. BACKEND: HOT-PLUG WORKER (Verbindung zum ESP)
# ============================================================================
class HotPlugWorker(QThread):
    data_received = pyqtSignal(float, float) 
    service_detected = pyqtSignal(str)       
    status_changed = pyqtSignal(str)         
    ack_received = pyqtSignal(str)           # 'ack' oder 'nak' auf #SET_ALL
    
    def __init__(self):
        super().__init__()
        self.ser = None
        self.is_running = True
        self.paused = False 
        self._current_status = None 
        self.service_active = False   # Service-Dialog offen -> weitere #WELCOME ignorieren
        self.suppress_until = 0.0     # nach dem Dialog gepufferte #WELCOME ignorieren

    def _welcome_allowed(self):
        return not self.service_active and time.time() > self.suppress_until

    def set_status(self, color):
        if self._current_status != color:
            self.status_changed.emit(color)
            self._current_status = color

    def run(self):
        self.set_status('gray')
        initial_ports = set([p.device for p in serial.tools.list_ports.comports()])
        connected_port = None

        while self.is_running:
            if self.paused:
                self.msleep(100)
                continue

            if connected_port is None:
                current_ports = set([p.device for p in serial.tools.list_ports.comports()])
                new_ports = current_ports - initial_ports
                
                if new_ports:
                    target_port = list(new_ports)[0]
                    self.set_status('red_blink')
                    try:
                        self.ser = serial.Serial(target_port, 115200, timeout=1)
                        self.ser.reset_input_buffer()
                        found_mode = False
                        for _ in range(15): 
                            if not self.is_running:
                                break
                            line = self.ser.readline().decode('ascii', errors='ignore').strip()
                            if line.startswith('#WELCOME'):
                                connected_port = target_port
                                self.set_status('blue') 
                                self.service_detected.emit(line)
                                found_mode = True
                                break
                            elif line.startswith('$'):
                                connected_port = target_port
                                self.set_status('green') 
                                found_mode = True
                                break
                        if not found_mode:
                            self.ser.close()
                            initial_ports = current_ports 
                    except Exception:
                        self.set_status('red')
                        time.sleep(1)
                else:
                    initial_ports = current_ports
                    time.sleep(0.5)
            else:
                try:
                    if not (self.ser and self.ser.in_waiting):
                        self.msleep(5)        # sonst läuft die Schleife mit 100 % CPU
                        continue
                    line = self.ser.readline().decode('ascii', errors='ignore').strip()
                    if line.startswith('$'):
                        self.set_status('green')
                        parts = line.split(';')
                        if len(parts) >= 5: 
                            try:
                                curr = float(parts[2])
                                mx_hw = float(parts[3])
                                self.data_received.emit(curr, mx_hw)
                            except ValueError:
                                pass
                    elif line.startswith('#WELCOME'):
                        if self._welcome_allowed():
                            self.set_status('blue')
                            self.service_detected.emit(line)
                    elif line.startswith('#ACK_SAVE'):
                        self.ack_received.emit('ack')
                    elif line.startswith('#NAK_SAVE'):
                        self.ack_received.emit('nak')
                except Exception:
                    self.set_status('red')
                    connected_port = None
                    try: self.ser.close()
                    except: pass
                    initial_ports = set([p.device for p in serial.tools.list_ports.comports()])

    def send_command(self, cmd):
        if self.ser and self.ser.is_open:
            try:
                self.ser.write(f"{cmd}\n".encode())
            except Exception:
                pass

# ============================================================================
# 2. SERVICE MENÜ (ESP Konfiguration)
# ============================================================================
class ServiceDialog(QDialog):
    def __init__(self, welcome_str, worker, parent=None):
        super().__init__(parent)
        self.worker = worker
        self.pending_arm = None
        self.saved_arm = None
        self._exit_sent = False
        self.setWindowTitle("🔧 SERVICE MODE ACCESS")
        self.resize(500, 420)
        self.setWindowFlags(self.windowFlags() | Qt.WindowType.WindowStaysOnTopHint)
        self.setStyleSheet("""
            QDialog { background-color: #2b2b2b; color: #ffffff; border: 2px solid #0077ff; }
            QLabel { font-size: 11pt; font-weight: bold; color: #cccccc; font-family: 'Segoe UI'; }
            QLineEdit { background-color: #111; color: #00ff00; font-family: Consolas; font-size: 12pt; padding: 5px; border: 1px solid #555; }
            QPushButton { background-color: #0077ff; color: white; font-size: 11pt; padding: 8px; border-radius: 4px; font-weight: bold; }
            QPushButton:disabled { background-color: #444; color: #888; }
            QCheckBox { color: #cccccc; }
        """)
        layout = QFormLayout(self)
        layout.setSpacing(15)
        parts = welcome_str.split('*')[0].split(';')      # Prüfsummen-Anhang *00 abschneiden
        self.lbl_sn = QLabel(parts[1] if len(parts)>1 else "?")
        self.lbl_model = QLabel(parts[2] if len(parts)>2 else "?")
        self.inp_arm = QLineEdit(parts[3] if len(parts)>3 else "125.0")
        self.inp_k = QLineEdit(parts[4] if len(parts)>4 else "100000.0")
        self.inp_trig = QLineEdit(parts[5] if len(parts)>5 else "0.20")
        try:
            self.device_arm = float(self.inp_arm.text())
        except ValueError:
            self.device_arm = None
        layout.addRow("SERIAL ID:", self.lbl_sn)
        layout.addRow("MODEL TYPE:", self.lbl_model)
        layout.addRow(QLabel("--- KALIBRIERUNG (FLASH) ---"))
        layout.addRow("Hebellänge [mm]:", self.inp_arm)
        layout.addRow("Kalibrier-Faktor (K):", self.inp_k)
        layout.addRow("Trigger Schwelle [Nm]:", self.inp_trig)
        self.chk_adopt = QCheckBox("Hebellänge auch im Hauptfenster übernehmen")
        self.chk_adopt.setChecked(True)
        layout.addRow(self.chk_adopt)
        self.lbl_msg = QLabel("")
        self.lbl_msg.setWordWrap(True)
        layout.addRow(self.lbl_msg)
        self.btn_save = QPushButton("💾 SPEICHERN & REBOOT")
        self.btn_save.clicked.connect(self.save_data)
        layout.addRow(self.btn_save)

        self.ack_timer = QTimer(self)
        self.ack_timer.setSingleShot(True)
        self.ack_timer.timeout.connect(lambda: self.on_ack('timeout'))
        self.worker.ack_received.connect(self.on_ack)

    def _msg(self, text, ok=False):
        self.lbl_msg.setStyleSheet(f"color: {'#77ff77' if ok else '#ff8888'}; font-weight: normal;")
        self.lbl_msg.setText(text)

    def save_data(self):
        try:
            arm = float(self.inp_arm.text().replace(',', '.'))
            k = float(self.inp_k.text().replace(',', '.'))
            trig = float(self.inp_trig.text().replace(',', '.'))
        except ValueError:
            self._msg("Bitte nur Zahlen eingeben.")
            return
        if not (0 < arm <= 2000) or k <= 1 or trig < 0:
            self._msg("Ungültig: Hebellänge 0–2000 mm, K größer als 1, Trigger ≥ 0.")
            return
        self.pending_arm = arm
        self.btn_save.setEnabled(False)
        self._msg("Speichere …", ok=True)
        self.worker.send_command(f"#SET_ALL;{arm};{k};{trig}")
        self.ack_timer.start(2500)

    def on_ack(self, result):
        if self.pending_arm is None:
            return
        self.ack_timer.stop()
        if result == 'ack':
            self.saved_arm = self.pending_arm
            self.worker.send_command("#EXIT")
            self._exit_sent = True
            QMessageBox.information(self, "Info", "Im Flash gespeichert. ESP startet neu.")
            self.accept()
        else:
            self.pending_arm = None
            self.btn_save.setEnabled(True)
            self._msg("Der ESP hat die Werte abgelehnt. Nichts gespeichert." if result == 'nak'
                      else "Keine Bestätigung vom ESP. Wahrscheinlich nichts gespeichert – nochmal versuchen.")

    def lever_for_main(self):
        """Hebellänge, die das Hauptfenster übernehmen soll (oder None)."""
        if not self.chk_adopt.isChecked():
            return None
        return self.saved_arm if self.saved_arm is not None else self.device_arm

    def reject(self):
        if not self._exit_sent:
            self.worker.send_command("#EXIT")
            self._exit_sent = True
        super().reject()

    def done(self, r):
        self.ack_timer.stop()
        try:
            self.worker.ack_received.disconnect(self.on_ack)
        except TypeError:
            pass
        super().done(r)

# ============================================================================
# 3. MAIN GUI (PRO EDITION + FILTER)
# ============================================================================
class DynoGUI(QMainWindow):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("DYNO-CHECK V2.4 | PRO ANALYZER + EMI FILTER")
        self.resize(1300, 850)
        
        # --- LOGGER VARIABLEN ---
        self.is_recording = False
        self.is_auto_armed = False
        self.start_time = 0
        self.time_offset = 0  
        self.all_x = []
        self.all_y = []
        self.unsaved = False
        self.peak = 0.0          # Peak aus den GEFILTERTEN Werten (HW-Peak enthält Störspitzen)
        self.last_arm = 125.0    # letzter gültiger Hebelarm
        self.auto_thr = 0.05     # kg, Betrag (beide Lastrichtungen)
        
        # --- DATEN FILTER (NEU) ---
        # Puffer für die letzten 5 Werte (Median Filter)
        self.input_buffer = deque([0.0]*5, maxlen=5)
        
        # --- OVERLAY VARIABLEN ---
        self.overlays = [] 
        self.overlay_colors = ['#00ffff', '#ff00ff', '#ffff00', '#ffffff', '#ffaa00', '#0088ff']
        
        # Stylesheet
        self.setStyleSheet("""
            QMainWindow { background-color: #121212; }
            QWidget { color: #e0e0e0; font-family: 'Segoe UI', sans-serif; }
            QFrame#Panel { background-color: #1e1e1e; border: 1px solid #333; border-radius: 5px; }
            QLabel#Header { font-size: 14pt; font-weight: bold; color: #888; }
            QLabel#BigVal { font-size: 80pt; font-weight: bold; color: #00ff00; font-family: 'Consolas'; }
            QLabel#MaxVal { font-size: 40pt; font-weight: bold; color: #ff8c00; font-family: 'Consolas'; }
            QLabel#NmVal { font-size: 30pt; font-weight: bold; color: #00ccff; font-family: 'Consolas'; }
            
            QListWidget { background-color: #111; border: 1px solid #444; font-size: 10pt; }
            QListWidget::item { padding: 5px; }
            
            QLineEdit { background-color: #222; color: #fff; font-size: 12pt; border: 1px solid #555; padding: 4px; }
            
            QPushButton { font-weight: bold; padding: 8px; border-radius: 4px; font-size: 10pt; background-color: #333; border: 1px solid #555; }
            QPushButton:hover { background-color: #444; }
            QPushButton#BtnStart { background-color: #006600; border: 1px solid #00aa00; }
            QPushButton#BtnStop { background-color: #880000; border: 1px solid #ff0000; }
            QPushButton#BtnClear { background-color: #444400; border: 1px solid #ffff00; color: #ffff00; }
            QPushButton#BtnAuto { background-color: #aa6600; border: 1px solid #ffaa00; }
        """)

        central = QWidget()
        self.setCentralWidget(central)
        main_layout = QVBoxLayout(central)

        # HEADER
        header_layout = QHBoxLayout()
        self.status_led = QLabel("  ")
        self.status_led.setFixedSize(20, 20)
        self.update_led('gray')
        lbl_title = QLabel("DYNO-CHECK V2.4 | STEPPER & SERVO BENCH")
        lbl_title.setObjectName("Header")
        header_layout.addWidget(self.status_led)
        header_layout.addWidget(lbl_title)
        header_layout.addStretch()
        main_layout.addLayout(header_layout)

        # MAIN CONTENT
        content_layout = QHBoxLayout()
        
        # 1. GRAPH
        self.plot_widget = pg.PlotWidget()
        self.plot_widget.setBackground('#000000')
        self.plot_widget.showGrid(x=True, y=True, alpha=0.3)
        self.plot_widget.setLabel('left', 'Last', units='kg')
        self.plot_widget.setLabel('bottom', 'Zeit', units='s')
        self.plot_widget.addLegend()
        self.curve = self.plot_widget.plot(name="LIVE", pen=pg.mkPen(color='#00ff00', width=3))
        self.curve.setZValue(10)
        content_layout.addWidget(self.plot_widget, stretch=3)

        # 2. SIDE PANEL
        right_panel = QFrame()
        right_panel.setObjectName("Panel")
        right_layout = QVBoxLayout(right_panel)
        
        # -- Live Werte --
        right_layout.addWidget(QLabel("LIVE LAST [kg]"), alignment=Qt.AlignmentFlag.AlignCenter)
        self.lbl_live = QLabel("0.00")
        self.lbl_live.setObjectName("BigVal")
        right_layout.addWidget(self.lbl_live, alignment=Qt.AlignmentFlag.AlignCenter)
        
        right_layout.addWidget(QLabel("DREHMOMENT [Nm]"), alignment=Qt.AlignmentFlag.AlignCenter)
        self.lbl_nm = QLabel("0.00")
        self.lbl_nm.setObjectName("NmVal")
        right_layout.addWidget(self.lbl_nm, alignment=Qt.AlignmentFlag.AlignCenter)

        line = QFrame()
        line.setFrameShape(QFrame.Shape.HLine)
        line.setStyleSheet("color: #333;")
        right_layout.addWidget(line)
        
        # -- Settings --
        hbox_lever = QHBoxLayout()
        hbox_lever.addWidget(QLabel("Hebelarm (mm):"))
        self.inp_lever = QLineEdit("125.0")
        self.inp_lever.setFixedWidth(80)
        hbox_lever.addWidget(self.inp_lever)
        right_layout.addLayout(hbox_lever)

        right_layout.addSpacing(10)
        
        # -- Peak --
        right_layout.addWidget(QLabel("PEAK HOLD [kg]"), alignment=Qt.AlignmentFlag.AlignCenter)
        self.lbl_max = QLabel("0.00")
        self.lbl_max.setObjectName("MaxVal")
        right_layout.addWidget(self.lbl_max, alignment=Qt.AlignmentFlag.AlignCenter)
        self.lbl_peak_info = QLabel("0.00 Nm  |  HW-Peak roh: –")
        self.lbl_peak_info.setStyleSheet("color: #888; font-size: 9pt;")
        right_layout.addWidget(self.lbl_peak_info, alignment=Qt.AlignmentFlag.AlignCenter)
        
        # -- Overlays --
        right_layout.addWidget(QLabel("VERGLEICHS-MESSUNGEN:"))
        self.list_overlays = QListWidget()
        self.list_overlays.setSelectionMode(QAbstractItemView.SelectionMode.NoSelection)
        self.list_overlays.itemChanged.connect(self.toggle_overlay_visibility)
        right_layout.addWidget(self.list_overlays)
        
        btn_rm_overlays = QPushButton("🗑 OVERLAYS LÖSCHEN")
        btn_rm_overlays.clicked.connect(self.clear_all_overlays)
        right_layout.addWidget(btn_rm_overlays)
        right_layout.addSpacing(10)

        # -- CONTROLS --
        ctrl_layout = QVBoxLayout()
        
        # Recorder
        hbox_rec = QHBoxLayout()
        self.btn_start = QPushButton("▶ START / RESUME")
        self.btn_start.setObjectName("BtnStart")
        self.btn_start.clicked.connect(self.start_recording)
        
        self.btn_stop = QPushButton("II PAUSE")
        self.btn_stop.setObjectName("BtnStop")
        self.btn_stop.clicked.connect(self.stop_recording)
        self.btn_stop.setEnabled(False)
        
        hbox_rec.addWidget(self.btn_start)
        hbox_rec.addWidget(self.btn_stop)
        ctrl_layout.addLayout(hbox_rec)
        
        # Clear
        self.btn_clear = QPushButton("✨ NEUE MESSUNG (RESET GRAPH)")
        self.btn_clear.setObjectName("BtnClear")
        self.btn_clear.clicked.connect(self.clear_graph_data)
        ctrl_layout.addWidget(self.btn_clear)
        
        # Auto Trigger
        self.btn_auto = QPushButton(self.auto_text())
        self.btn_auto.setObjectName("BtnAuto")
        self.btn_auto.setCheckable(True)
        self.btn_auto.clicked.connect(self.toggle_auto_trigger)
        ctrl_layout.addWidget(self.btn_auto)

        # File Ops
        hbox_file = QHBoxLayout()
        btn_export = QPushButton("💾 EXPORT")
        btn_export.clicked.connect(self.export_data)
        btn_load = QPushButton("📂 LADEN")
        btn_load.clicked.connect(self.load_overlay)
        hbox_file.addWidget(btn_export)
        hbox_file.addWidget(btn_load)
        ctrl_layout.addLayout(hbox_file)

        # HW Ops
        hbox_hw = QHBoxLayout()
        btn_reset = QPushButton("HW-RESET")
        btn_reset.setStyleSheet("color: orange;")
        btn_reset.clicked.connect(self.req_reset)
        btn_tara = QPushButton("HW-TARA")
        btn_tara.clicked.connect(self.req_tara)
        hbox_hw.addWidget(btn_reset)
        hbox_hw.addWidget(btn_tara)
        ctrl_layout.addLayout(hbox_hw)

        right_layout.addLayout(ctrl_layout)
        content_layout.addWidget(right_panel, stretch=1)
        main_layout.addLayout(content_layout)

        # Worker Start
        self.worker = HotPlugWorker()
        self.worker.data_received.connect(self.update_data)
        self.worker.status_changed.connect(self.update_led)
        self.worker.service_detected.connect(self.open_service_menu)
        self.worker.start()

    # ========================================================================
    # LOGIK: DATEN UPDATE & FILTERUNG (HIER PASSIERT DIE MAGIE)
    # ========================================================================
    def update_data(self, curr, mx_hw):
        # 1. Rohwert in den 5er Puffer schieben
        self.input_buffer.append(curr)
        
        # 2. Median berechnen: Puffer sortieren und den mittleren Wert nehmen
        # Beispiel: [0.0, 0.0, 2.17, 0.0, 0.0] -> sortiert [0, 0, 0, 0, 2.17] -> Mitte ist 0.
        sorted_buf = sorted(self.input_buffer)
        filtered_val = sorted_buf[2]
        
        # 3. Kleines "Zero Clamping" gegen Rauschen (opt. auch gegen den -0.01 Peak)
        if -0.02 < filtered_val < 0.02:
            filtered_val = 0.0

        # Peak aus den gefilterten Werten (der HW-Peak im ESP enthält die Störspitzen)
        if abs(filtered_val) > abs(self.peak):
            self.peak = filtered_val

        arm_mm = self.get_arm()
        k_nm = 9.81 * (arm_mm / 1000.0)

        # UI Updates
        self.lbl_live.setText(f"{filtered_val:.2f}")
        self.lbl_max.setText(f"{self.peak:.2f}")
        self.lbl_peak_info.setText(f"{self.peak * k_nm:.2f} Nm  |  HW-Peak roh: {mx_hw:.2f} kg")
        self.lbl_nm.setText(f"{filtered_val * k_nm:.2f}")

        # Auto-Trigger auf gefilterte Werte, beide Lastrichtungen
        if self.is_auto_armed and not self.is_recording:
            if abs(filtered_val) > self.auto_thr:
                self.start_recording()
                self.btn_auto.setChecked(False)
                self.is_auto_armed = False
                self.btn_auto.setText(self.auto_text())

        # Recording
        if self.is_recording:
            current_time = time.time() - self.start_time + self.time_offset
            self.all_x.append(current_time)
            self.all_y.append(filtered_val) # Speichern des gefilterten Werts
            self.unsaved = True
            self.curve.setData(self.all_x, self.all_y)

    # ========================================================================
    # LOGIK: RECORDER
    # ========================================================================
    def start_recording(self):
        self.is_recording = True
        self.start_time = time.time() 
        if self.all_x:
            self.time_offset = self.all_x[-1]
        else:
            self.time_offset = 0
        self.btn_start.setEnabled(False)
        self.btn_stop.setEnabled(True)
        self.btn_stop.setText("II PAUSE")
        self.btn_stop.setStyleSheet("background-color: #aa4400; color: white; border: 1px solid #ff6600;")
        self.btn_clear.setEnabled(False) 
        self.btn_auto.setEnabled(False)   # Auto-Start würde sonst die laufende Aufnahme löschen

    def stop_recording(self):
        self.is_recording = False
        self.btn_start.setEnabled(True)
        self.btn_start.setText("▶ RESUME") 
        self.btn_stop.setEnabled(False)
        self.btn_stop.setStyleSheet("")
        self.btn_clear.setEnabled(True)
        self.btn_auto.setEnabled(True)

    def clear_graph_data(self):
        if self.unsaved and self.all_x:
            if QMessageBox.question(self, "Neue Messung", "Die aktuelle Messung ist nicht gespeichert. Verwerfen?") \
                    != QMessageBox.StandardButton.Yes:
                return False
        self.all_x.clear()
        self.all_y.clear()
        self.curve.setData([], [])
        self.time_offset = 0
        self.unsaved = False
        self.peak = 0.0
        self.lbl_max.setText("0.00")
        self.worker.send_command("#RST")   # HW-Peak im ESP mit zurücksetzen
        self.btn_start.setText("▶ START")
        return True

    def get_arm(self):
        """Hebelarm aus dem Eingabefeld; bei ungültiger Eingabe der letzte gültige Wert."""
        try:
            v = float(self.inp_lever.text().replace(',', '.'))
            if 0 < v <= 2000:
                self.last_arm = v
        except ValueError:
            pass
        return self.last_arm

    def auto_text(self):
        return f"⚡ AUTO-START (> {self.auto_thr:.2f} kg)".replace('.', ',')

    def export_data(self):
        if not self.all_x: return
        arm_mm = self.get_arm()

        now_str = datetime.now().strftime("%Y-%m-%d_%H-%M-%S")
        filename, _ = QFileDialog.getSaveFileName(self, "Speichern", f"Dyno_{now_str}", "CSV (*.csv)")
        if filename:
            try:
                with open(filename, 'w', newline='', encoding='utf-8-sig') as f:
                    writer = csv.writer(f, delimiter=';')
                    writer.writerow(["Zeit [s]", "Last [kg]", "Drehmoment [Nm]"])
                    for t, y in zip(self.all_x, self.all_y):
                        nm = y * 9.81 * (arm_mm / 1000.0)
                        writer.writerow([
                            f"{t:.4f}".replace('.', ','),
                            f"{y:.4f}".replace('.', ','),
                            f"{nm:.4f}".replace('.', ',')
                        ])
                img = os.path.splitext(filename)[0] + ".png"
                self.grab().save(img, 'png')
                self.unsaved = False
                QMessageBox.information(self, "OK", f"Gespeichert (inkl. Nm):\n{filename}")
            except Exception as e:
                QMessageBox.critical(self, "Fehler", str(e))

    # ========================================================================
    # LOGIK: OVERLAYS & HARDWARE
    # ========================================================================
    def load_overlay(self):
        filename, _ = QFileDialog.getOpenFileName(self, "Messung laden", "", "CSV Files (*.csv)")
        if not filename: return
        try:
            x_data, y_data = [], []
            with open(filename, 'r', encoding='utf-8-sig', errors='replace') as f:
                reader = csv.reader(f, delimiter=';')
                next(reader, None)
                for row in reader:
                    if len(row) >= 2:
                        try:
                            t = float(row[0].replace(',', '.'))
                            v = float(row[1].replace(',', '.'))
                            x_data.append(t)
                            y_data.append(v)
                        except: continue 
            
            if not x_data: return
            color_idx = len(self.overlays) % len(self.overlay_colors)
            color_hex = self.overlay_colors[color_idx]
            short_name = os.path.basename(filename)
            
            curve_item = self.plot_widget.plot(
                x_data, y_data, name=short_name, 
                pen=pg.mkPen(color=color_hex, width=1, style=Qt.PenStyle.DashLine)
            )
            curve_item.setZValue(1)
            list_item = QListWidgetItem(short_name)
            list_item.setFlags(list_item.flags() | Qt.ItemFlag.ItemIsUserCheckable)
            list_item.setCheckState(Qt.CheckState.Checked)
            list_item.setForeground(QColor(color_hex))
            self.list_overlays.addItem(list_item)
            self.overlays.append({'curve': curve_item, 'list_item': list_item})
        except Exception as e:
            QMessageBox.critical(self, "Fehler", f"Fehler: {e}")

    def toggle_overlay_visibility(self, item):
        for obj in self.overlays:
            if obj['list_item'] == item:
                if item.checkState() == Qt.CheckState.Checked: obj['curve'].show()
                else: obj['curve'].hide()
                break

    def clear_all_overlays(self):
        for obj in self.overlays:
            self.plot_widget.removeItem(obj['curve'])
        self.overlays.clear()
        self.list_overlays.clear()

    def toggle_auto_trigger(self):
        if self.btn_auto.isChecked():
            if not self.clear_graph_data():
                self.btn_auto.setChecked(False)
                return
            self.is_auto_armed = True
            self.btn_auto.setText("⏳ WAITING...")
        else:
            self.is_auto_armed = False
            self.btn_auto.setText(self.auto_text())

    def req_tara(self): self.worker.send_command("#TARA")
    def req_reset(self):
        self.peak = 0.0
        self.lbl_max.setText("0.00")
        self.worker.send_command("#RST")

    def open_service_menu(self, msg):
        # Worker liest weiter (für #ACK_SAVE), ignoriert aber weitere #WELCOME
        self.worker.service_active = True
        dlg = ServiceDialog(msg, self.worker, self)
        dlg.exec()
        arm = dlg.lever_for_main()
        if arm is not None:
            self.inp_lever.setText(f"{arm:.1f}")
            self.last_arm = arm
        self.worker.suppress_until = time.time() + 4.0
        self.worker.service_active = False
        self.worker.set_status('red_blink')

    def closeEvent(self, event):
        if self.unsaved and self.all_x:
            if QMessageBox.question(self, "Beenden", "Die aktuelle Messung ist nicht gespeichert. Trotzdem beenden?") \
                    != QMessageBox.StandardButton.Yes:
                event.ignore()
                return
        # Thread sauber beenden und Port freigeben
        self.worker.is_running = False
        self.worker.wait(3000)
        try:
            if self.worker.ser:
                self.worker.ser.close()
        except Exception:
            pass
        super().closeEvent(event)

    def update_led(self, state):
        c = "#333"
        if state == 'green': c = "#00ff00"
        elif state == 'blue': c = "#0088ff"
        elif state == 'red': c = "#ff0000"
        elif state == 'red_blink': c = "#ffaa00"
        self.status_led.setStyleSheet(f"border-radius:10px; border:2px solid #222; background-color:{c};")

if __name__ == "__main__":
    app = QApplication(sys.argv)
    window = DynoGUI()
    window.show()
    sys.exit(app.exec())