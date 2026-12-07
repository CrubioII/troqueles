from django.db import migrations, models


def copy_numero(apps, schema_editor):
    Factura = apps.get_model("cotizaciones", "Factura")
    for f in Factura.objects.all():
        f.consecutivo_dian = f"FAC-{f.numero:04d}"
        f.save(update_fields=["consecutivo_dian"])


class Migration(migrations.Migration):

    dependencies = [
        ("cotizaciones", "0071_remision_textos_editables"),
    ]

    operations = [
        migrations.AddField(
            model_name="factura",
            name="consecutivo_dian",
            field=models.CharField(default="", max_length=50),
            preserve_default=False,
        ),
        migrations.RunPython(copy_numero, migrations.RunPython.noop),
        migrations.AlterModelOptions(name="factura", options={"ordering": ["-id"]}),
        migrations.RemoveField(model_name="factura", name="numero"),
    ]
