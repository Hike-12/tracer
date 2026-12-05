from repo import lookup


def get_value(widget, bonus):
    adjusted = widget + bonus
    return lookup(adjusted)
