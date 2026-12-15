from django.db import migrations

# Catálogo inicial de papeles. Precio en 0: el Admin le pone el precio por
# pliego. No toca papeles que ya existan con el mismo nombre y gramaje.
PAPELES = [
    ("Propalcote", 115, ""),
    ("Propalcote", 150, ""),
    ("Propalcote", 200, ""),
    ("Propalcote", 240, ""),
    ("Propalcote", 300, ""),
    ("Propalcote", 350, ""),
    ("Súper bulk", 305, ""),
    ("Súper bulk", 330, ""),
    ("Buena", 250, "Ecológico"),
    ("Papel Kraft", 250, "Bolsas"),
    ("Cartón Kraft calibre 40", 0, ""),
    ("Papel antigrasa", 40, "Alimentos"),
    ("Cartón antigrasa", 250, "Alimentos"),
    ("Cartón micro corrugado", 0, ""),
    ("Cartón corrugado", 0, ""),
    ("Cartón fibra sólida", 0, ""),
]


def cargar(apps, schema_editor):
    Papel = apps.get_model("cotizaciones", "Papel")
    for nombre, gramaje, material in PAPELES:
        Papel.objects.get_or_create(
            nombre=nombre, gramaje=gramaje,
            defaults={"material": material, "precio": 0, "activo": True},
        )


class Migration(migrations.Migration):
    dependencies = [("cotizaciones", "0078_papel_gramaje_opcional")]
    operations = [migrations.RunPython(cargar, migrations.RunPython.noop)]
