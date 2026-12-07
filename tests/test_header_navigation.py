import pytest
from jinja2 import Environment, PackageLoader, StrictUndefined, select_autoescape

from app_kit.header_navigation import header_navigation, require_portal_href


def test_config_and_optional_menu_without_module_strip():
    with pytest.raises(ValueError):
        require_portal_href("")
    env = Environment(
        loader=PackageLoader("app_kit", "templates"),
        autoescape=select_autoescape(),
        undefined=StrictUndefined,
    )
    template = env.get_template("header.html")
    params = {
        "app_title": "Mittagstisch",
        "header_nav": header_navigation(
            "staging",
            "Mittagstisch",
            "/meine",
            avatar_links=[{"label": "Buchungen", "href": "/meine"}],
            module_nav=[{"label": "Übersicht", "href": "/"}],
            help_href="//example.invalid",
        ),
        "user": {"name": "Mitglied"},
        "user_initials": lambda name: name[0],
        "csrf": "",
        "overview_active": False,
    }
    html = template.render(params)
    assert 'href="https://start-staging.dhw.wien/"' in html
    assert "data-dhw-sticky-tabs" in html
    assert header_navigation("staging", "Vorschau", "/", sticky_tabs=False)["sticky_tabs"] is False
    assert 'href="/meine" aria-current="page"' in html
    assert "dhw-module-nav" not in html and "example.invalid" not in html
    assert "dhw-header-tools" not in html
    params["header_nav"]["guard"] = {"mode": "block", "message": "Aufnahme läuft"}
    blocked = template.render(params)
    assert 'href="/meine"' not in blocked and 'aria-describedby="dhw-nav-lock"' in blocked
    assert 'type="submit" disabled' in blocked


@pytest.mark.parametrize(
    ("pathname", "module_home", "href", "current"),
    [
        ("/wifi", "/wifi", "/wifi", ' aria-current="page"'),
        ("/wifi/details", "/wifi", "/wifi", ""),
        ("/wifi", "//example.invalid", "/", ""),
        ("/", None, "/", ""),
    ],
)
def test_signet_and_module_name_have_separate_destinations(pathname, module_home, href, current):
    env = Environment(loader=PackageLoader("app_kit", "templates"), undefined=StrictUndefined)
    html = env.get_template("header.html").render(
        app_title="WLAN",
        header_nav=header_navigation("start", "WLAN", pathname, module_home=module_home),
        user=None,
    )
    assert 'href="https://start.dhw.wien/" aria-label="Startseite"' in html
    assert f'<a class="dhw-app-name" href="{href}"{current}>WLAN</a>' in html


@pytest.mark.parametrize("action", [None, "/suche"])
def test_header_actions_render_search_before_profile(action):
    env = Environment(
        loader=PackageLoader("app_kit", "templates"),
        autoescape=select_autoescape(default_for_string=True),
        undefined=StrictUndefined,
    )
    template = env.from_string(
        "{% from 'header_search.html' import header_search %}"
        "{% set header_actions %}{{ header_search('query', 'Seiten suchen', action=action,"
        " value=query) }}{% endset %}{% include 'header.html' %}"
    )
    html = template.render(
        app_title="Beispiel", header_nav=header_navigation("start", "Beispiel", "/"),
        user={"name": "Demo Person"}, user_initials=lambda name: name[0], csrf="",
        action=action, query='<Test "A">',
    )
    assert html.index('class="dhw-header-actions"') < html.index('class="dhw-profile"')
    assert 'for="query">Seiten suchen</label>' in html
    assert 'aria-labelledby="query-label"' in html
    assert 'type="search" name="q"' in html
    assert 'value="&lt;Test &#34;A&#34;&gt;"' in html
    assert 'class="dhw-header-search-mark" aria-hidden="true"' in html
    assert 'class="dhw-header-search-clear" aria-label="Suche leeren"' in html
    if action:
        assert 'method="get" action="/suche"' in html
    else:
        assert '<div class="dhw-header-search" role="search"' in html


def test_unique_most_specific_active_target():
    entries = [
        {"label": value, "href": value} for value in ["/", "/meine", "/meine/detail", "/meine-alt"]
    ]
    nav = header_navigation("start", "Meeting", "/meine/detail/123", module_nav=entries)
    assert [(item["href"], item["current"]) for item in nav["tabs"] if item["current"]] == [
        ("/meine/detail", "location")
    ]
