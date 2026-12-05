/* Gemeinsamer PWA-Installationshelfer, Version 2.
   Fasst KEINEN Service Worker, KEINEN Cache und KEIN Manifest an. */
(() => {
  'use strict';
  const TIMEOUT_MS = 4000;
  const ua = navigator.userAgent;
  const IOS = /iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const FIREFOX = /firefox|fxios/i.test(ua);
  const ANDROID = /android/i.test(ua);

  const imAppModus = () =>
    ['standalone', 'fullscreen', 'minimal-ui', 'window-controls-overlay'].some(m => matchMedia('(display-mode: ' + m + ')').matches) ||
    navigator.standalone === true;

  const TEXT = {
    preparing:  ['App wird vorbereitet …',       'Der Browser prüft die Installation.', true,  true ],
    ready:      ['App installieren',             'Die App ist bereit.',                 false, false],
    confirm:    ['Bitte im Dialog bestätigen …', '',                                    true,  true ],
    installing: ['Installation läuft …',         'Die App wird eingerichtet.',          true,  true ],
    installed:  ['App installiert ✓',            'Installation abgeschlossen.',         true,  false],
    manual:     ['So installierst du die App',   'Möglicherweise bereits installiert.', false, false]
  };

  let deferred = null, state = 'preparing', timer = null, ui = null;

  function anleitung(){
    if (IOS) return 'In Safari unten auf das Teilen-Symbol tippen, dann „Zum Home-Bildschirm“.';
    if (FIREFOX && ANDROID) return 'Menü ⋮ → „Installieren“ bzw. „Zur Startseite hinzufügen“.';
    if (FIREFOX) return 'Firefox auf dem PC kann keine Apps installieren. Bitte Chrome oder Edge verwenden.';
    if (ANDROID) return 'Browser-Menü ⋮ → „App installieren“ oder „Zum Startbildschirm hinzufügen“. Ist die App schon installiert, steht dort „App öffnen“.';
    return 'Rechts in der Adressleiste das Installieren-Symbol anklicken oder Menü ⋮ → „App installieren“.';
  }

  function set(s){
    if (state === 'installed' && s !== 'installed') return;
    state = s;
    if (s !== 'preparing' && timer){ clearTimeout(timer); timer = null; }
    render();
  }

  function render(){
    if (!ui) return;
    const [t, info, aus, spin] = TEXT[state];
    ui.box.dataset.state = state;
    ui.button.disabled = aus;
    ui.spinner.hidden = !spin;
    ui.text.textContent = t;
    ui.info.textContent = info;
    if (state !== 'manual') ui.help.hidden = true;
  }

  // Listener sofort setzen, noch bevor das DOM steht, damit kein Event verloren geht
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; set('ready'); });
  window.addEventListener('appinstalled', () => { deferred = null; set('installed'); });

  function start(){
    const box = document.getElementById('pwaInstallBox');
    if (!box) return;
    ui = {box, button: document.getElementById('pwaInstallButton'), spinner: document.getElementById('pwaInstallSpinner'),
          text: document.getElementById('pwaInstallText'), info: document.getElementById('pwaInstallInfo'), help: document.getElementById('pwaInstallHelp')};
    if (imAppModus()){ box.hidden = true; return; }
    if (deferred) state = 'ready';
    else if (IOS) state = 'manual';
    else timer = setTimeout(() => { if (!deferred) set('manual'); }, TIMEOUT_MS);
    render();

    ui.button.addEventListener('click', async () => {
      if (state === 'manual'){ ui.help.textContent = anleitung(); ui.help.hidden = !ui.help.hidden; return; }
      if (state !== 'ready' || !deferred) return;
      const p = deferred; deferred = null;
      set('confirm');
      try {
        await p.prompt();
        const wahl = await p.userChoice;
        set(wahl.outcome === 'accepted' ? 'installing' : 'manual');
      } catch (err) {
        console.error('PWA-Installation fehlgeschlagen:', err);
        set('manual');
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
