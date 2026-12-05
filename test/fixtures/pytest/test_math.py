from service import calculate


class TestMath:
    async def test_selected(self, tmp_path):
        (tmp_path / "artifact.txt").write_text("isolated")
        answer = await calculate(21)
        assert answer == 42

    def test_other(self):
        raise AssertionError("should not run")


def test_failure():
    value = 42
    assert value == 41
