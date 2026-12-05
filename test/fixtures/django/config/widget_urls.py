from django.urls import path
from .views import widget

urlpatterns = [path("widgets/<int:item_id>/", widget)]
