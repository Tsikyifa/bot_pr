# PR.Social — Console d’automatisation Multi-Comptes

Interface web et worker Playwright permettant d’automatiser les tâches Instagram (**Follow** et **Like**) sur **PR.Social** avec gestion multi-comptes, profils Chromium isolés, support **Proxy / Tor par compte** et suivi persistant des gains.

---

## Fonctionnalités

- **Mode Navigateur (Playwright)** :
  - Sélection prioritaire des tâches ayant le **plus de places restantes** (puis meilleure récompense).
  - Ouverture du lien Instagram depuis PR.Social, exécution réelle du **Follow / Suivre** ou **Like / J’aime**, vérification du changement d’état sur Instagram, puis clic sur **Check my follow / Vérifier** et **Next task**.
  - Ignore automatiquement les tâches déjà prises (*All places are taken*), les tâches nécessitant une capture d’écran, les tâches d’autres réseaux et gère les pauses horaires PR.Social (*A break to keep your accounts safe*).
- **Multi-Comptes isolés** :
  - Profils Chromium distincts (`server/.browser-profile`, `server/.browser-profile-2`, etc.), démarrables individuellement ou en parallèle.
  - Paramétrage réseau indépendant par compte : **IP directe**, **Tor (auto)** avec rotation d’IP (`Nouvelle IP`), ou **Proxy manuel** (`http://`, `https://`, `socks5://`).
- **Suivi & Persistance** :
  - Logs en direct par compte et par niveau (*Tous*, *Succès*, *Alertes*, *Erreurs*) via WebSocket.
  - Aperçu persistant des gains (**Aujourd’hui**, **Cette semaine**, **Ce mois**, **Total cumulé**, graphique **7 derniers jours**) stocké dans `server/.bot-stats.json` et mis en cache dans le navigateur (`localStorage`).

---

## Prérequis

- **Node.js** `v20+` (avec `npm`)
- **Google Chrome**, **Chromium** ou **Microsoft Edge** (Windows)
- *(Optionnel)* **Tor** si vous souhaitez utiliser le mode **Tor (auto)**

---

## Installation sur Linux (Kali / Ubuntu / Debian)

### 1. Installer les dépendances système (si besoin)
```bash
sudo apt update
sudo apt install -y chromium tor
```
*(Omettez `tor` si vous n’utilisez que l’IP directe ou un proxy manuel.)*

### 2. Installer le Backend
```bash
cd server
npm install
cp .env.example .env
npm run dev
```
Le serveur HTTP tourne sur `http://localhost:3001` et le WebSocket sur `ws://localhost:3002`.

### 3. Installer et lancer le Frontend (dans un autre terminal)
```bash
npm install
npm run dev
```
Ouvrez l’interface dans votre navigateur : `http://localhost:5173`.

---

## Installation et guide complet sur Windows

### 1. Prérequis Windows
1. Installez **Node.js LTS** depuis [nodejs.org](https://nodejs.org/).
2. Assurez-vous d’avoir **Google Chrome** (ou **Microsoft Edge**) installé.
3. *(Optionnel — uniquement pour le mode Tor)* :
   - Téléchargez le **Tor Expert Bundle** (ou **Tor Browser**) sur [torproject.org](https://www.torproject.org/download/tor/).
   - Extrayez-le par exemple dans `C:\tor` (afin d’avoir `C:\tor\tor\tor.exe`) ou installez Tor Browser à l’emplacement par défaut.

### 2. Configurer le Backend (PowerShell ou CMD)
```powershell
cd server
npm install
copy .env.example .env
```
Éditez `server\.env` avec le Bloc-notes uniquement si vous devez préciser les chemins :
```env
PORT=3001
HEADLESS=false
# Décommentez seulement si Chrome n'est pas trouvé automatiquement :
# CHROME_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe
# Pour Tor (Expert Bundle ou Tor Browser) :
# TOR_PATH=C:\tor\tor\tor.exe
```

Puis lancez le backend :
```powershell
npm run dev
```

### 3. Lancer le Frontend (dans un second terminal PowerShell)
Depuis la racine du projet :
```powershell
npm install
npm run dev
```
Ouvrez ensuite `http://localhost:5173` dans votre navigateur.

> **Important pour Windows** : ne copiez pas les dossiers `server/.browser-profile*` ou `server/.tor-data` d’un autre PC Linux vers Windows — laissez l’application créer des profils neufs sous Windows et reconnectez-vous une fois.

---

## Guide d’utilisation

1. **Configurer un compte** :
   - Dans le panneau **Comptes configurés**, cliquez sur **Éditer** sur `Compte 1` (ou `Compte 2`, ou **+ Ajouter**).
   - Indiquez un nom et éventuellement le `@pseudo_instagram` si plusieurs Instagram sont liés au même compte PR.Social.
   - Choisissez le mode réseau :
     - **IP directe** : utilise votre connexion internet normale.
     - **Tor (auto)** : démarre un tunnel Tor dédié sur un port SOCKS5 local. Utilisez **Vérifier IP** ou **Nouvelle IP** pour tester/changer l’IP de sortie.
     - **Proxy manuel** : renseignez `http://ip:port` (avec utilisateur/mot de passe si besoin) ou `socks5://ip:port` (sans mot de passe, limitation Chromium).
2. **Connecter les sessions** :
   - Cliquez sur **Connexion** sur la carte du compte pour ouvrir sa fenêtre Chrome/Chromium dédiée.
   - Connectez-vous une fois à **PR.Social** et à **Instagram** (les sessions restent sauvegardées dans `server/.browser-profile*`).
3. **Régler la cadence et démarrer** :
   - Dans **Paramètres globaux**, choisissez le filtre (*Abonnements & Likes*, *Abonnements uniquement*, *Likes uniquement*), la cadence (**Rapide** `5–10s`, **Normal** `10–20s`, **Prudent** `20–30s`, **Très long** `30–40s`) et la limite par session.
   - Cliquez sur **Démarrer** sur un compte ou **Tout démarrer**.

---

## Bonnes pratiques anti-restriction

- **PR.Social** : évitez d’utiliser plusieurs comptes PR.Social distincts sur la **même adresse IP** en même temps. PR.Social autorise en revanche de lier plusieurs comptes Instagram sur **un seul compte PR.Social**.
- **Cloudflare / Instagram avec Tor** : certains nœuds de sortie Tor sont bloqués par Cloudflare Turnstile ou Instagram. Si une connexion échoue, utilisez **Nouvelle IP** ou passez sur une IP directe / proxy résidentiel ou 4G.
- **Cadence** : pour limiter les rejets en vérification différée (*My tasks* → *On review*) et les blocages Instagram, préférez **Normal (`10–20s`)** ou **Prudent (`20–30s`)** plutôt que `5–10s`.

---

## Dépannage rapide

- **Le navigateur ne s’ouvre pas sur Windows** : vérifiez le chemin de `chrome.exe` et définissez `CHROME_PATH` dans `server/.env`.
- **« Tor n’est pas installé » sur Windows** : téléchargez le Tor Expert Bundle et renseignez `TOR_PATH=C:\chemin\vers\tor.exe` dans `server/.env`, puis redémarrez le serveur.
- **CAPTCHA / Vérification humaine** : résolvez le contrôle directement dans la fenêtre Chrome/Chromium concernée puis cliquez sur **Reprendre** dans la console web.
- **Port déjà utilisé (`3001` / `3002`)** : fermez l’ancien terminal backend ou modifiez `PORT` dans `server/.env`.
