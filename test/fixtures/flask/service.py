from repo import lookup


def get_value(widget, bonus):
    adjusted = widget + bonus
    try:
        {}["optional"]
    except KeyError:
        pass
    return lookup(adjusted)
