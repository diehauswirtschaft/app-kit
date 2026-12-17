# App-kit

App-kit ist die gemeinsame Bibliothek für Kopfzeile, Navigation und Design der
HausWirtschaft-Apps. Für die Anmeldung mit Keycloak gibt es optionale
OIDC-Bausteine für Python und Node/SvelteKit. Jede App verwaltet ihre Routen,
Berechtigungen und Sitzungen selbst.

**Du startest eine neue App?** [app-example](https://github.com/diehauswirtschaft/app-example)
bietet startfertige Vorlagen für FastAPI und SvelteKit. Dort ist app-kit bereits
in einer festgelegten Version eingebunden. Diese README erklärt die Einbindung
und Konfiguration von app-kit, auch für bestehende Apps.

## Basisstile und Kopfzeile einbinden

1. Lege im Lockfile deiner App einen geprüften App-kit-Commit oder ein geprüftes
   Release fest.
2. Wähle den Adapter für Svelte 5, Vue 3 oder Python/Jinja. Binde die Styles
   einmal für die ganze App ein. Bei JavaScript gilt diese Reihenfolge:
   `tokens.css`, `header.css`, `base.css`, optional `blocks.css`. In Python
   liefert `design_css()` alle vier Dateien in derselben Reihenfolge.
3. Verwende die Routen deiner App. Übergib den aktuellen Pfad, damit die
   Kopfzeile den aktiven Link markieren kann. Lies das Portalziel (`start` oder
   `staging`) aus deiner Deployment-Konfiguration.

`base.css` wendet die Design-Tokens auf den Seitenhintergrund, die Schrift
und den Tastaturfokus an. Setze `<main class="dhw-main">` um den Seiteninhalt.
Die Klasse gibt dem Inhalt einen flexiblen Seitenabstand und eine maximale
Breite. Der Hell- und Dunkelmodus folgt der Systemeinstellung.

Die Beispiele zeigen zwei Registerkarten (**Übersicht**, **Dokumente**) und zwei
Links im Profilmenü (**Einstellungen**, **Hilfe**). Das Profilmenü erscheint nur,
wenn die serverseitige Sitzung eine Anmeldung bestätigt. Links ersetzen keine
Berechtigungsprüfung.

Das W-Signet heißt für Screenreader „Startseite“ und führt zur Startseite des
Portals. Der Titel-Link heißt wie die App oder das Modul. Bei eigenständigen
Apps führt er zu `/`. Ein Portal mit eingebetteten Modulen übergibt den
registrierten Einstiegspfad als `moduleHome` (bei Jinja: `module_home` in
`header_navigation()`). Übergib auch auf Unterseiten diesen Einstiegspfad,
nicht den aktuellen Pfad.

### Svelte 5

```svelte
<script lang="ts">
  import '@diehauswirtschaft/app-kit/tokens.css';
  import '@diehauswirtschaft/app-kit/header.css';
  import '@diehauswirtschaft/app-kit/base.css';
  import AppHeader from '@diehauswirtschaft/app-kit/svelte/AppHeader.svelte';
  import type { PortalTarget } from '@diehauswirtschaft/app-kit/navigation';

  let { portalTarget, pathname, user }: {
    portalTarget: PortalTarget;
    pathname: string;
    user: { name: string } | null;
  } = $props();
</script>

<AppHeader title="Beispiel-App" {portalTarget} {pathname}
  authenticated={user !== null} userName={user?.name ?? ''}
  moduleNav={[
    { label: 'Übersicht', href: '/uebersicht' },
    { label: 'Dokumente', href: '/dokumente' },
  ]}
  avatarLinks={[
    { label: 'Einstellungen', href: '/einstellungen' },
    { label: 'Hilfe', href: '/hilfe' },
  ]}
/>
```

Übergib in SvelteKit `page.url.pathname` aus `$app/state`. Das Profilmenü
verlinkt standardmäßig `/profil` und sendet einen POST an `/auth/logout`. Stelle
beide Routen bereit und setze den serverseitigen CSRF-Schutz deiner App für die
Abmeldung durch.

Mit `profileHref={null}` blendest du den Link „Mein Profil“ aus. Mit
`logoutAction` und `logoutFields` passt du die Abmeldung an die Anmeldung deiner
App an. Bei Auth.js sendet das Formular so das CSRF-Token an `/auth/signout`:

```svelte
<AppHeader title="Beispiel-App" {portalTarget} {pathname} authenticated
  userName={user.name} profileHref={null}
  logoutAction="/auth/signout" logoutFields={{ csrfToken }}
/>
```

Beide Werte müssen Pfade derselben Origin ohne URL-Parameter sein. Bei einem
ungültigen Wert sendet das Formular an `/auth/logout`, und der Profillink
entfällt. Felder mit ungültigem Namen oder ohne Text als Wert lässt die
Kopfzeile weg.

Mit dem optionalen Svelte-Snippet `headerActions` kannst du eigene
Bedienelemente direkt vor dem Profilmenü einsetzen. Die App bestimmt selbst,
auf welchen Seiten sie erscheinen. Der Header liefert weder Suchlogik noch eine
Berechtigungsprüfung für den Inhalt. Ohne Snippet bleibt die Kopfzeile unverändert.

```svelte
<script>
  import AppHeader from '@diehauswirtschaft/app-kit/svelte/AppHeader.svelte'
  import HeaderSearch from '@diehauswirtschaft/app-kit/svelte/HeaderSearch.svelte'
</script>

<AppHeader title="Beispiel-App" portalTarget="start" authenticated>
  {#snippet headerActions()}
    <HeaderSearch label="Seiten suchen" action="/suche" />
  {/snippet}
</AppHeader>
```

Mit `action` sendet Enter ein GET-Formular ohne JavaScript. Der Suchbegriff
steht standardmäßig im Parameter `q`. Für Live-Suche lass `action` weg und
binde den Suchbegriff mit `bind:value`. Die App filtert daraus ihre eigenen
Daten. Der gemeinsame Baustein rendert das Feld, die Beschriftung und die
Schaltfläche zum Leeren. Die Bibliothek führt keine Suche aus.

Das Snippet und das Profilmenü bleiben auch dann nebeneinander, wenn sie auf
eine neue Zeile umbrechen. Die App muss ihre Bedienelemente so gestalten, dass
sie bei schmalen Viewports schrumpfen oder umbrechen können.

### Vue 3

```vue
<script setup lang="ts">
import '@diehauswirtschaft/app-kit/tokens.css'
import '@diehauswirtschaft/app-kit/header.css'
import '@diehauswirtschaft/app-kit/base.css'
import AppHeader from '@diehauswirtschaft/app-kit/vue/AppHeader.vue'
import type { PortalTarget } from '@diehauswirtschaft/app-kit/navigation'

defineProps<{
  portalTarget: PortalTarget
  pathname: string
  user: { name: string } | null
}>()
const emit = defineEmits<{ logout: [] }>()
</script>

<template>
  <AppHeader title="Beispiel-App" :portal-target="portalTarget" :pathname="pathname"
    :authenticated="user !== null" :user-name="user?.name ?? ''"
    :module-nav="[
      { label: 'Übersicht', href: '/uebersicht' },
      { label: 'Dokumente', href: '/dokumente' },
    ]"
    :avatar-links="[
      { label: 'Einstellungen', href: '/einstellungen' },
      { label: 'Hilfe', href: '/hilfe' },
    ]"
    @logout="emit('logout')"
  />
</template>
```

Verbinde `logout` mit der lokalen, CSRF-geschützten Abmeldefunktion deiner App.

### Python / Jinja

```python
from app_kit import user_initials
from app_kit.header_navigation import header_navigation
from jinja2 import Environment, PackageLoader, select_autoescape

jinja = Environment(loader=PackageLoader('app_kit', 'templates'),
                    autoescape=select_autoescape())
jinja.globals['user_initials'] = user_initials


def header_context(portal_target, pathname, *, user, csrf):
    title = 'Beispiel-App'
    return {
        'app_title': title,
        'overview_active': pathname == '/',
        'header_nav': header_navigation(
            portal_target, title, pathname,
            module_nav=[
                {'label': 'Übersicht', 'href': '/uebersicht'},
                {'label': 'Dokumente', 'href': '/dokumente'},
            ],
            avatar_links=[
                {'label': 'Einstellungen', 'href': '/einstellungen'},
                {'label': 'Hilfe', 'href': '/hilfe'},
            ],
        ),
        'user': user,  # Angemeldete Person mit Namen oder None.
        'csrf': csrf,
    }
```

1. Wenn du schon eine Jinja-Umgebung hast, ergänze den App-kit-Loader neben dem
   Loader deiner App.
2. Übergib `header_context(...)` an die Vorlage. Binde die Kopfzeile mit
   `{% include 'header.html' %}` ein.
3. Stelle `design_css()` als lokales Stylesheet bereit. Liefere unter
   `/assets/app-kit/` die Dateien `logo.svg`, `logo-dark.svg`, `signet.svg` und
   `signet-dark.svg` über `brand_logo_svg()` aus. Liefere unter demselben Pfad
   `shell.js` und `navigation.js` über `shell_asset()` aus.
4. Prüfe bei `POST /auth/logout` das Formularfeld `_csrf` auf dem Server.

Der optionale Einfügepunkt `header_actions` nimmt gerenderte Inhalte aus
deiner Jinja-Vorlage auf. Ohne Inhalt bleibt die Kopfzeile unverändert. Das
Makro `header_search` rendert dasselbe Suchfeld wie die Svelte-Komponente:

```jinja
{% from 'header_search.html' import header_search %}
{% set header_actions %}
  {{ header_search('header-query', 'Seiten suchen', action='/suche') }}
{% endset %}
{% include 'header.html' %}
```

Verwende eine eindeutige ID und ein lokales Formularziel deiner App. Für
Live-Suche lass `action` weg und höre in deinem Skript auf das native
`input`-Ereignis. `shell.js` übernimmt das Leeren des Felds und löst dabei
ebenfalls `input` aus. Übergib keine HTML-Fragmente aus Benutzereingaben als
Inhalt des Einfügepunkts.

Registerkarten sind normale Links. Die App entscheidet, ob sie die Navigation
im Browser selbst übernimmt. Verwende für zusätzliche Links und Profilbilder
Pfade auf derselben Origin, ohne URL-Parameter oder Fragmente. Die Leiste
erscheint ab zwei gültigen Registerkarten und zeigt höchstens fünf. Mit
`stickyTabs: false` (in Python: `sticky_tabs=False`) bleibt die Leiste beim
Scrollen nicht oben stehen.

## Bausteine: Karte, Panel, Raster, Formular, Hinweis, Dialog

`blocks.css` liefert gemeinsame Bausteine als reine CSS-Klassen. Sie
funktionieren in Svelte, Vue und Jinja gleich. Binde die Datei in JavaScript
nach `base.css` ein:

```js
import '@diehauswirtschaft/app-kit/blocks.css';
```

In Python ist sie in `design_css()` bereits enthalten. Die Datei setzt keine
Element-Stile. Bestehende Seiten bleiben deshalb gleich, bis du eine Klasse
verwendest. Alle Farben kommen aus `tokens.css`.

| Baustein | Klassen |
| --- | --- |
| Seitenraster | `dhw-columns` mit `dhw-columns-2`, `-3` oder `-4`; `dhw-split` (zwei gleich breite Spalten, z. B. Eingabe und Erklärung) |
| Panel | `dhw-panel`, `dhw-kicker` |
| Karte | `dhw-card` mit `dhw-card-body`, `-title`, `-text`, `-meta`; Varianten `dhw-card-featured` (mit `dhw-card-band` und `dhw-card-arrow`), `dhw-card-compact`, `dhw-card-planned`; Symbolfläche `dhw-card-icon`; Farbton `dhw-tone-aqua`, `-azure`, `-amber`, `-blush` |
| Status | `dhw-status` mit `dhw-status-available` oder `dhw-status-planned` |
| Formular | `dhw-form`, `dhw-form-row`, `dhw-field`, `dhw-field-hint`, `dhw-field-error` |
| Hinweis | `dhw-alert` mit `dhw-alert-info`, `-success`, `-warning`, `-danger`; `dhw-alert-title`; `dhw-alert-action` für einen eigenständigen Link (44 px Zielhöhe) |
| Dialog | `dhw-dialog` für das native `<dialog>`, `dhw-dialog-actions` |
| Hilfsklasse | `dhw-visually-hidden` |

Der Pfeil auf `dhw-card-featured` ist ein dezenter, dekorativer Kreis
(`aria-hidden`, die ganze Karte ist der Link): hell Alabaster mit Navy-Pfeil,
dunkel Navy mit weißem Pfeil, beim Hover etwas dunkler. Die Farben kommen aus
`--dhw-card-arrow-bg`, `-fg` und `-hover`, nicht aus den Button-Tokens
`--dhw-action-*`.

Schriftgrößen kommen aus einer kleinen Skala in `tokens.css`. Die Werte
sind in rem, damit die Schrift mit der Grundschrift des Browsers mitwächst.
Kein Wert liegt unter 13 px.

| Token | Größe bei 16 px Grundschrift |
| --- | --- |
| `--dhw-text-xs` | 13 px |
| `--dhw-text-sm` | 14 px |
| `--dhw-text-md` | 16 px |
| `--dhw-text-lg` | 18 px |
| `--dhw-text-xl` | 20 px |
| `--dhw-text-h1` | 32 bis 48 px, fluid |

Verwende in deiner App `font-size: var(--dhw-text-sm)` statt fester Werte.

Das Raster hat drei feste Breakpoints. Unter 72rem werden drei oder vier
Spalten zu zwei. Unter 50rem steht alles in einer Spalte, und Karten werden zu
kompakten Zeilen. Unter 38rem stapeln sich Formularzeilen und Dialogknöpfe.

```html
<div class="dhw-columns dhw-columns-3">
  <a class="dhw-card dhw-card-compact" href="/dokumente">
    <span class="dhw-card-icon" aria-hidden="true"><svg>…</svg></span>
    <span class="dhw-card-body">
      <strong class="dhw-card-title">Dokumente</strong>
      <span class="dhw-card-text">Protokolle und Vorlagen.</span>
    </span>
  </a>
</div>

<div class="dhw-alert dhw-alert-danger" role="alert">
  <p class="dhw-alert-title"><span class="dhw-visually-hidden">Fehler:</span>
    Das hat nicht geklappt.</p>
</div>

<div class="dhw-field">
  <label for="name">Name</label>
  <input id="name" aria-invalid="true" aria-describedby="name-fehler">
  <p class="dhw-field-error" id="name-fehler">Bitte gib einen Namen ein.</p>
</div>
```

Nenne Status und Hinweisart immer als Text. Farbe allein reicht nicht.
Verwende `role="alert"` nur für Fehler, sonst `role="status"`. Eine Karte mit
`dhw-card-planned` ist kein Link. Öffne einen Dialog mit `showModal()`. Dann
übernimmt der Browser Fokus, Escape und den inerten Hintergrund. Alle
Bausteine zeigt die [Demo-Seite](docs/bausteine/index.html). Starte dafür im
Repository einen lokalen Webserver, zum Beispiel
`python3 -m http.server --bind 127.0.0.1`, und öffne `/docs/bausteine/`.

## Optional: Serverseitige Anmeldung mit OIDC (Python und Node/SvelteKit)

Eigenständige Apps verwenden einen vertraulichen Keycloak-Client je Umgebung.
Siehe [Keycloak-Client-Vorlage](deploy/keycloak-web-client.template.json).

1. Die Vorlage setzt `fullScopeAllowed: false`. Weise deshalb die Rollen zu, die
   zur Anmeldung berechtigen (zum Beispiel `dhw-member-role`). Der Menüpfad in
   Keycloak lautet **Clients → `<client>` → Client scopes → `<client>-dedicated`
   → Scope → Assign role**.
2. Prüfe in `dhw-dev` unter **Evaluate**, ob die Rollen im Access-Token unter
   `realm_access.roles` stehen. Ohne eine passende Rolle lehnt die App die
   Anmeldung ab.

Die Tokens bleiben auf dem Server. Der Browser erhält nur eine undurchsichtige
Sitzungskennung in einem Cookie, das an den Host der App gebunden ist. Die App
stellt ihren eigenen `SessionStore` bereit und prüft die Berechtigungen für ihre
Routen. Weder der Python- noch der Node-Baustein schreibt eine Datenbank vor.

### Python-Backend

```python
from app_kit.auth import OIDC

auth = OIDC(settings, store=session_store)
```

Einen Fachdienst im Namen der angemeldeten Person aufrufen (Token Exchange nach
RFC 8693, zum Beispiel das Mitgliederverzeichnis `dhw-member-api`):

```python
user = await auth.authenticate(request)          # zuerst, in derselben Anfrage
token = await auth.exchange(request, audience="dhw-member-api", scope="directory:read")
```

Der getauschte Token bleibt auf dem Server: nicht in der Session, nicht im Cookie,
nicht in der Antwort. `exchange()` prüft Signatur, die eigene App als `azp`,
dieselbe Person, die **exakte** Audience und den Scope und hält das Ergebnis bis
kurz vor Ablauf im Speicher; beim Abmelden wird es verworfen. Verweigert Keycloak
den Tausch (etwa ohne passende Rolle), wirft es `AuthError`, bei einem Ausfall
`AuthUnavailable`. In Keycloak braucht der Client dafür Standard Token Exchange
und den Ziel-Scope als **Optional** Client Scope (Einrichtung beim jeweiligen
Fachdienst, z. B. `scripts/keycloak-member-api.sh` in dhw-start).

### Node-/SvelteKit-Backend

```ts
import { OIDC, type SessionStore } from '@diehauswirtschaft/app-kit/oidc';

export const auth = new OIDC(
  {
    issuer: 'https://auth.diehauswirtschaft.at/realms/dhw-dev',
    clientId: 'dhw-example-web',
    audience: 'dhw-example-web',
    origin: 'https://example.dhw.wien',
    clientSecretFile: '/run/secrets/oidc-client-secret',
    sessionKeyFile: '/run/secrets/session-key', // 32 Byte, base64url-kodiert
    admissionRoles: ['dhw-member-role'],
  },
  { store: sessionStore satisfies SessionStore },
);
```

Verbinde die Routen und den Server-Hook so:

| Route oder Hook | App-kit-Methode |
| --- | --- |
| `/auth/login` | `auth.loginResponse()` |
| `/auth/callback` | `auth.callbackResponse(request)` |
| `hooks.server.ts` | `auth.authenticate(request)` |
| `POST /auth/logout` | `auth.logoutResponse(request, { csrfToken, expectedCsrf })` |

Die [Anleitung zum Sitzungsspeicher](docs/session-storage-migration.md) erklärt,
welche Operationen atomar sein müssen und wie du SQLite oder PostgreSQL
in beiden Stacks einbindest. Verwende SQLite auf einem Host mit lokalem,
persistentem Speicher. Für mehrere Hosts verwende PostgreSQL. Führe die
Schema-Migration separat aus.

## Lokale Prüfungen

```sh
uv sync --locked --python 3.13
uv run --locked ruff check src tests scripts
uv run --locked pytest -q
npm ci --ignore-scripts
node --test tests/*.test.mjs
```

Starte die isolierten Tests für den PostgreSQL-Adapter mit
`uv run --locked --extra postgres python scripts/test_postgres.py -q`.
Führe diese Tests nie gegen eine Datenbank im laufenden Betrieb aus. Lokale
Prüfungen ersetzen keine Abnahme mit echtem SSO, im Browser und in der
Zielumgebung. Siehe [SECURITY.md](SECURITY.md).
