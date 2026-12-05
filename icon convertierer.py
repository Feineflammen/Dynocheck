from PIL import Image
img = Image.open("dyno_icon.png")
# Mehrere Größen ins .ico, sonst skaliert Windows das 256er für Taskleiste/Explorer unscharf herunter
img.save("dyno_icon.ico", format='ICO', sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
