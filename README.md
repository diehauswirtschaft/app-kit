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

### Nach der Anmeldung zur angeforderten Seite zurückkehren

Ohne Angabe bleibt das Ziel `/`. Für einen geschützten Seitenaufruf kann die App
beim Start der Anmeldung einen **lokalen Seitenpfad** festlegen:

```python
return await auth.login(request, return_to="/geschuetzt")
```

```js
return auth.loginResponse({ returnTo: '/geschuetzt' })
```

Auch `auth.login({ returnTo })` in Node akzeptiert diese Option. Der Pfad bleibt
im verschlüsselten, einmalig verwendbaren Login-Zustand auf dem Server. Der
OIDC-Callback bleibt unverändert. Erst nach erfolgreicher Anmeldung antwortet
der Callback mit HTTP 303 und dem gespeicherten Pfad.

Die App wählt das Ziel aus ihren erlaubten Seiten und prüft beim erneuten GET
alle Rechte. Keine ungeprüften `next`-Parameter übernehmen. Erlaubt sind bis zu
2048 ASCII-Zeichen: ein führender `/`, weitere Pfadsegmente mit Buchstaben,
Ziffern, `-`, `_`, `.`, `~` und optional ein abschließender `/`. Ausgeschlossen
sind `//`, die Segmente `.` und `..`, der Bereich `/auth`, Prozentkodierung,
Query und Fragment. Ungültige Ziele ergeben `AuthError`. Datenabrufe und
Schreibaktionen bei fehlender Sitzung nicht automatisch umleiten.

### Python-Backend

```python
from app_kit.auth import OIDC

auth = OIDC(settings, store=session_store)
```

Ohne konfigurierte Ziele ist nur Anmeldung möglich. Für Token Exchange nach
RFC 8693 konfigurierst du nach Freigabe je Ziel ein festes Paar aus Audience und
Scope. Das Beispiel zeigt das Mitgliederverzeichnis. Der lokale Eintrag ersetzt
weder die Freigabe in Keycloak noch die Prüfung durch den Dienst.

```python
from dataclasses import replace

# Einmal beim Start im Servercode, keine Werte aus dem Browser.
directory = ("dhw-member-api", "directory:read")
settings = replace(settings, exchange_targets=frozenset({directory}))
auth = OIDC(settings, store=session_store)

# Im geschützten Handler erst die Sitzung und die fachliche Aktion prüfen.
user = await auth.authenticate(request)
if user is None:
    raise PermissionError("Anmeldung erforderlich")
require_editor_access(user)  # fachliche Prüfung der App
token = await auth.exchange(request, audience=directory[0], scope=directory[1])
```

Verwende dieselbe OIDC-Instanz und denselben ASGI-Request wie bei `authenticate()`.
Verschiedene Starlette-Wrapper desselben ASGI-Scopes sind möglich. Die Bindung im
Request enthält weder den Login-Token noch die Benutzerkennung. Der Adapter liest
beide aus der verschlüsselten Sitzung. Der getauschte Token bleibt auf dem Server:
nicht in der Session, nicht im Cookie, nicht in der Antwort. `exchange()` prüft Signatur, die eigene App als `azp`,
dieselbe Person, die Ziel-Audience (zusätzlich nur `account`) und genau einen
Fach-Scope nach dem Schema `ressource:aktion`. Weitere Fach-Scopes werden
abgewiesen, auch wenn sie der App unbekannt sind. OIDC-Scopes wie `profile`
bleiben möglich. Audience und Scope müssen aus festem Servercode kommen.

Die Laufzeit beträgt höchstens 900 Sekunden. Für den Sitzungscache gilt die frühere
Frist aus `exp` und `expires_in` ab Anfragebeginn. Bei höchstens 60 Sekunden
Restzeit ist ein neuer Tausch nötig. Pro OIDC-Instanz teilen sich gleichzeitige
Anfragen derselben Sitzung, Login-Generation, Audience und desselben Scopes einen
Tausch. Ein Refresh beginnt eine neue Generation, die normale Verlängerung der
Inaktivitätsfrist nicht. Der Tausch selbst verlängert die Sitzung nicht.
Abmeldung oder Refresh machen alte Ergebnisse unbrauchbar. Andere Prozesse
prüfen den gemeinsamen Sitzungsspeicher, teilen aber keine Zieltoken im Speicher.

Der Adapter begrenzt den Austausch auf 5 Sekunden, 64 KiB Antwort und 32 laufende
Tauschvorgänge pro Instanz. Verweigert Keycloak den Tausch, wirft der Adapter
`AuthError`, bei Ausfall oder Überlastung `AuthUnavailable` (Unterklasse von
`AuthError`, zuerst behandeln). Bei 401 oder 403 **der Fach-API** ruft der
Fachclient `auth.discard_exchange(request, audience=directory[0], scope=directory[1],
used_token=token)` auf. Keine automatische Wiederholung und kein Logout.

In Keycloak braucht der Client dafür Standard Token Exchange
und den Ziel-Scope als **Optional** Client Scope (Einrichtung beim jeweiligen
Fachdienst, z. B. `scripts/keycloak-member-api.sh` in dhw-start).

#### Verzeichnisclient für Python (lokaler Entwurf)

Wenn die App das Verzeichnis nutzen darf, übernimmt der Fachclient den Tausch
und den API-Aufruf. Verwende ihn **statt** `auth.exchange()` im Handler.
Konfiguriere `origin` einmal beim Start aus der freigegebenen Serverkonfiguration.
Das folgende Beispiel setzt die OIDC-Einstellungen von oben voraus.

```python
from app_kit.directory import DirectoryClient

# Beim Start: kein Pfad, keine Query, kein abschließender Schrägstrich.
directory_client = DirectoryClient(auth, origin="https://member-api.internal")

# Im Handler nach authenticate() und fachlicher Berechtigungsprüfung:
members = await directory_client.members(request, request_id=request_id)
```

`groups()` liest den Gremienkatalog. `group_members(request, key, request_id=...)`
liefert die Personen eines Gremiums. Alle drei Aufrufe brauchen die durchgereichte
Request-ID. Sie liefern unveränderliche Tupel und behalten die Sortierung des Dienstes.
Verwende `Member.id` statt des Namens, um gleichnamige Personen zu unterscheiden.
Die Kennung gilt nur für die aufrufende App und ist kein Berechtigungsnachweis.

`DirectoryRejected.status` enthält 400, 401, 403 oder 404. Bei 401/403 verwirft der
Client den verwendeten Zieltoken selbst. Ein Ausfall oder eine fehlerhafte Antwort
führt zu `DirectoryUnavailable`, nicht zu einer leeren Liste. Die Fehler der Anmeldung
und des Tauschs bleiben unverändert. Der Fachclient begrenzt den GET auf 10 Sekunden
und 4 MiB. Er speichert keine Listen. Daraus folgt keine Freigabe zur Weitergabe
an den Browser.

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

#### Optionaler Token Exchange im Node-Backend (AP-10)

Ohne `exchangeTargets` bleibt es bei der Anmeldung. Für einen freigegebenen
Dienst ergänzt du in den OIDC-Einstellungen eine feste Zieltabelle. Beispiel:

```ts
const exchangeTargets = {
  directory: {
    audience: 'dhw-member-api',
    scopes: ['directory:read'],
    extraAudiences: ['account'],
    maxLifetimeSeconds: 900,
  },
} as const;
```

Übergib `exchangeTargets` beim Start im ersten Argument von `new OIDC(...)`.
Verwende im Fachclient **dieselbe OIDC-Instanz und dasselbe Request-Objekt**
wie bei `authenticate()`. Der Hook kann die Anmeldung bereits geprüft haben.
Der Zielname ist eine Konstante im Servercode, kein Parameter aus dem Browser.

```ts
// Nur serverseitig, nach erfolgreicher Anmeldung und fachlicher Prüfung der App.
const token = await auth.exchange(request, 'directory');
// readDirectory ist hier der feste serverseitige Fachaufruf der App.
const response = await readDirectory(token);
if (response.status === 401 || response.status === 403) {
  auth.discardExchange(request, 'directory', token);
}
```

Ein unbekanntes Ziel ist ein Konfigurationsfehler (`TypeError`). Für Sitzungsbindung,
Fristen, Fehler und das Verbot automatischer Wiederholungen gelten dieselben Regeln
wie bei Python. Der Node-Exchange verwendet `client_secret_post`, Python HTTP Basic.
Beide erwarten den exakten Keycloak-Endpunkt `<issuer>/protocol/openid-connect/token`.
Der Login-Access-Token darf weder eine konfigurierte Ziel-Audience noch einen
konfigurierten Fach-Scope enthalten. Das gilt auch für bestehende Sitzungen.

`@diehauswirtschaft/app-kit/exchange` ist der niedrigere Baustein für Backends mit
eigener Sitzungsverwaltung. `createTargetExchange` übernimmt **nicht** die Anmeldung,
Sitzungsprüfung, Zusammenführung paralleler Aufrufe oder Speicherung der Zieltoken.
Die Uhr und `expiresAt` dieses Bausteins verwenden Millisekunden, `OIDC.clock`
verwendet Sekunden. Für neue Apps den OIDC-Adapter verwenden.

#### Verzeichnisclient für Node (lokaler Entwurf)

Mit dem obigen Ziel `directory` übernimmt der Fachclient sowohl den Tausch als
auch die Verwerfung bei 401/403. Rufe `auth.exchange()` dafür nicht zusätzlich
auf. Verwende den Client nur im Servercode, nicht in einer Svelte-Komponente.

```ts
import { DirectoryClient } from '@diehauswirtschaft/app-kit/directory';

// Einmal beim Start, mit der freigegebenen HTTPS-Origin aus der Serverkonfiguration.
const directory = new DirectoryClient(auth, { origin: 'https://member-api.internal' });

// Erst nach erfolgreichem authenticate(request) und fachlicher Berechtigungsprüfung.
const members = await directory.members(request, { requestId });
```

`groups(request, { requestId })` liest den Katalog, `groupMembers(request, key,
{ requestId })` ein Gremium. Alle Methoden liefern unveränderliche Arrays. Wie
in Python gibt es keinen Listen-Cache, keine automatische Wiederholung und keine
Freigabe der Liste für den Browser. Behandle `DirectoryRejected.status` getrennt
von `DirectoryUnavailable`. Eine nicht erreichbare Liste ist keine leere Liste.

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
