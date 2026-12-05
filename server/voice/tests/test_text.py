from jarvis_voice.text import is_noise, sayable, speakable


def test_markdown_is_not_read_aloud():
    assert sayable("**Good** evening, _sir_. See [the news](https://x.y/z).") == "Good evening, sir. See the news."
    assert sayable("# Today\n- one\n- two") == "Today one two"
    assert sayable("Run `ls` here:\n```\nrm -rf /\n```\ndone") == "Run ls here: done"
    assert sayable("Visit https://example.com now") == "Visit the link now"


def test_titles_said_in_full():
    assert sayable("Dr. Manjunath, e.g. today") == "Doctor Manjunath, for example, today"


def test_noise_and_speakable():
    assert is_noise("Hmm.") and is_noise("a") and not is_noise("yes") and not is_noise("open the news")
    assert not speakable("—") and speakable("ok")
