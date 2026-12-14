from pathlib import Path
from dotenv import load_dotenv
import os

load_dotenv()

BASE_DIR = Path(__file__).resolve().parent.parent

SECRET_KEY = os.getenv("SECRET_KEY", "dev-secret-key-change-in-production")
DEBUG = os.getenv("DEBUG", "True") == "True"
ALLOWED_HOSTS = os.getenv("ALLOWED_HOSTS", "localhost,127.0.0.1").split(",")

# El balanceador de Lightsail (igual que el proxy de Azure App Service) termina
# TLS y reenvía HTTP plano con X-Forwarded-Proto. Sin esto, request.is_secure()
# es siempre False, así que DRF arma los links `next`/`previous` de la
# paginación como http:// — y la CSP del frontend (solo https:) los bloquea.
SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")

INSTALLED_APPS = [
    "django.contrib.admin",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "rest_framework",
    "corsheaders",
    "cotizaciones",
    "correos",
]

MIDDLEWARE = [
    "corsheaders.middleware.CorsMiddleware",
    "django.middleware.security.SecurityMiddleware",
    "whitenoise.middleware.WhiteNoiseMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
]

ROOT_URLCONF = "config.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.debug",
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
            ],
        },
    },
]

WSGI_APPLICATION = "config.wsgi.application"

DB_NAME = os.getenv("DB_NAME")
DB_USER = os.getenv("DB_USER")
DB_PASSWORD = os.getenv("DB_PASSWORD")
DB_HOST = os.getenv("DB_HOST")
DB_PORT = os.getenv("DB_PORT", "5432")
DB_SSLMODE = os.getenv("DB_SSLMODE", "require")

if all([DB_NAME, DB_USER, DB_PASSWORD, DB_HOST]):
    DATABASES = {
        "default": {
            "ENGINE": "django.db.backends.postgresql",
            "NAME": DB_NAME,
            "USER": DB_USER,
            "PASSWORD": DB_PASSWORD,
            "HOST": DB_HOST,
            "PORT": DB_PORT,
            "OPTIONS": {
                # Producción usa Supabase por TLS. El PostgreSQL efímero de
                # CI no expone TLS, por eso el workflow declara ``disable``.
                "sslmode": DB_SSLMODE,
            },
            # 0 = each request returns its connection when it ends. With 600,
            # every gunicorn thread (3 workers x 4 threads) kept its own
            # connection open, ~13 per container; during a Lightsail deploy the
            # old and new containers overlap and the Supabase session pooler
            # ran out of clients (EMAXCONNSESSION → 500s). The container now
            # runs in the pooler's region, so reconnecting per request is cheap.
            # Tunable without a rebuild through DB_CONN_MAX_AGE.
            "CONN_MAX_AGE": int(os.getenv("DB_CONN_MAX_AGE", "0")),
            "CONN_HEALTH_CHECKS": True,
        }
    }
else:
    DATABASES = {
        "default": {
            "ENGINE": "django.db.backends.sqlite3",
            "NAME": BASE_DIR / "db.sqlite3",
        }
    }

AUTH_PASSWORD_VALIDATORS = [
    {"NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator"},
    {"NAME": "django.contrib.auth.password_validation.MinimumLengthValidator"},
    {"NAME": "django.contrib.auth.password_validation.CommonPasswordValidator"},
    {"NAME": "django.contrib.auth.password_validation.NumericPasswordValidator"},
]

LANGUAGE_CODE = "es-co"
TIME_ZONE = "America/Bogota"
USE_I18N = True
USE_TZ = True

STATIC_URL = "static/"
STATIC_ROOT = BASE_DIR / "staticfiles"
STATICFILES_STORAGE = "whitenoise.storage.CompressedManifestStaticFilesStorage"

AZURE_STORAGE_CONNECTION_STRING = os.getenv("AZURE_STORAGE_CONNECTION_STRING")
MEDIA_URL = "/media/"
if AZURE_STORAGE_CONNECTION_STRING:
    DEFAULT_FILE_STORAGE = "storages.backends.azure_storage.AzureStorage"
    AZURE_CONNECTION_STRING = AZURE_STORAGE_CONNECTION_STRING
    AZURE_CONTAINER = os.getenv("AZURE_CONTAINER_NAME", "media")
    AZURE_URL_EXPIRATION_SECS = None
else:
    MEDIA_ROOT = BASE_DIR / "media"

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

# Los tracebacks de errores 500 van a stderr aunque DEBUG=False (el config por
# defecto de Django los filtra con require_debug_true y no llegan a los logs
# del contenedor).
LOGGING = {
    "version": 1,
    "disable_existing_loggers": False,
    "handlers": {"console": {"class": "logging.StreamHandler"}},
    "loggers": {"django.request": {"handlers": ["console"], "level": "ERROR"}},
}

REST_FRAMEWORK = {
    "DEFAULT_RENDERER_CLASSES": ["rest_framework.renderers.JSONRenderer"],
    "DEFAULT_PARSER_CLASSES": ["rest_framework.parsers.JSONParser"],
    "DEFAULT_PAGINATION_CLASS": "config.pagination.FlexiblePagination",
    "PAGE_SIZE": 50,
    "DEFAULT_AUTHENTICATION_CLASSES": [
        "rest_framework_simplejwt.authentication.JWTAuthentication",
    ],
    "DEFAULT_PERMISSION_CLASSES": [
        "rest_framework.permissions.IsAuthenticated",
    ],
}

from datetime import timedelta

SIMPLE_JWT = {
    "ACCESS_TOKEN_LIFETIME": timedelta(minutes=60),
    "REFRESH_TOKEN_LIFETIME": timedelta(days=7),
    "ROTATE_REFRESH_TOKENS": False,
    "AUTH_HEADER_TYPES": ("Bearer",),
}

CORS_ALLOWED_ORIGINS = os.getenv(
    "CORS_ALLOWED_ORIGINS",
    "http://localhost:3000,http://localhost:5173,http://127.0.0.1:5500"
).split(",")
CORS_ALLOW_ALL_ORIGINS = DEBUG
CORS_PREFLIGHT_MAX_AGE = 86400
# The SPA reads the PDF filename (it carries the REM- number) cross-origin.
CORS_EXPOSE_HEADERS = ["Content-Disposition"]

CSRF_TRUSTED_ORIGINS = os.getenv(
    "CSRF_TRUSTED_ORIGINS",
    "http://localhost:3000,http://127.0.0.1:8000"
).split(",")

# Confiar en los subdominios de los hosts gestionados para evitar errores CSRF
# 403 en producción. Los de Azure siguen aquí: el frontend vive en Static Web
# Apps y la API vieja de App Service se conserva como plan de reversa.
CSRF_TRUSTED_ORIGINS.extend([
    "https://*.cs.amazonlightsail.com",
    "https://*.azurewebsites.net",
    "https://*.azurestaticapps.net",
    "https://*.southcentralus-01.azurewebsites.net",
    "https://troqueles-api-jp-g7bzdyeubshzhfc0.southcentralus-01.azurewebsites.net"
])

EMAIL_BACKEND = (
    "django.core.mail.backends.console.EmailBackend"
    if DEBUG and not os.environ.get("EMAIL_HOST_USER")
    else "django.core.mail.backends.smtp.EmailBackend"
)
EMAIL_HOST = os.environ.get("EMAIL_HOST", "smtp.gmail.com")
EMAIL_PORT = int(os.environ.get("EMAIL_PORT", 587))
EMAIL_USE_TLS = True
EMAIL_HOST_USER = os.environ.get("EMAIL_HOST_USER", "")
EMAIL_HOST_PASSWORD = os.environ.get("EMAIL_HOST_PASSWORD", "")
DEFAULT_FROM_EMAIL = os.environ.get("DEFAULT_FROM_EMAIL", "Troqueles INK <noreply@troqueles.ink>")

# Correo del sector de contaduría: recibe copia de cada remisión liquidada.
# El `or` (y no un default de .get) es intencional: la variable puede venir
# definida pero vacía, y en ese caso también debe caer al valor por defecto.
CONTADURIA_EMAIL = os.environ.get("CONTADURIA_EMAIL") or "contabilidad@troquelesink.com"

# --- Batch de procesamiento de correos (app `correos`, ver correos/management/commands/procesar_correos.py) ---
IMAP_HOST = os.environ.get("IMAP_HOST", "mail.spacemail.com")
IMAP_PORT = int(os.environ.get("IMAP_PORT", 993))
IMAP_USER = os.environ.get("IMAP_USER", "produccion@troquelesink.com")
IMAP_PASSWORD = os.environ.get("IMAP_PASSWORD", "")
IMAP_CARPETA_COTIZAR = os.environ.get("IMAP_CARPETA_COTIZAR", "Cotizar")
TELEGRAM_TOKEN = os.environ.get("TELEGRAM_TOKEN", "")
TELEGRAM_CHAT_ID = os.environ.get("TELEGRAM_CHAT_ID", "")
BATCH_DIAS_ATRAS = int(os.environ.get("BATCH_DIAS_ATRAS", 3))
BATCH_DRY_RUN = os.environ.get("BATCH_DRY_RUN", "false").lower() == "true"

# --- Listener IMAP IDLE (correos/management/commands/escuchar_correos.py) ---
# 14 minutos y no los 29 que permite el RFC 2177: routers y firewalls cortan
# conexiones ociosas mucho antes de la media hora.
IMAP_IDLE_TIMEOUT = int(os.environ.get("IMAP_IDLE_TIMEOUT", 840))
# Margen tras el aviso del servidor para que una entrega multiparte termine
# de asentarse en el buzón antes de leerla.
IMAP_IDLE_GRACIA = int(os.environ.get("IMAP_IDLE_GRACIA", 5))
LISTENER_BACKOFF_MAX = int(os.environ.get("LISTENER_BACKOFF_MAX", 300))
