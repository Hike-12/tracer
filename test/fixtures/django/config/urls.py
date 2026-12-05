from django.urls import include, path

urlpatterns = [path("api/", include("config.widget_urls"))]
