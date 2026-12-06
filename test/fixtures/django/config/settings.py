SECRET_KEY = "test-only"
ROOT_URLCONF = "config.urls"
ALLOWED_HOSTS = []
DATABASES = {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}}
