# PR.Social Instagram Bot

Un bot Instagram pour automatiser les tâches via l'API PR.Social.

## Architecture

- **Backend** (Node.js/TypeScript) : Bot qui communique avec l'API PR.Social
- **Frontend** (React) : Interface web pour contrôler et surveiller le bot

## Installation

### Backend

```bash
cd server
npm install
cp .env.example .env
# Éditez .env avec votre API token et nom d'utilisateur Instagram
npm run dev
```

Le backend tourne sur `http://localhost:3001` et le WebSocket sur `ws://localhost:3002`.

### Frontend

```bash
cd ..
npm install
npm run dev
```

Le frontend est accessible sur `http://localhost:5173`.

## Configuration

1. Éditez `server/.env` :
   ```
   PR_SOCIAL_API_TOKEN=prsa_votre_token
   INSTAGRAM_USERNAME=votre_nom_utilisateur_instagram
   PORT=3001
   ```

## Utilisation

1. **Lier votre compte Instagram** :
   - Dans l'interface, entrez votre nom d'utilisateur Instagram
   - Cliquez sur "Link Account"

2. **Sélectionner un service** :
   - Choisissez un service Instagram (Follow, Like, etc.)
   - Les services disponibles sont chargés depuis l'API PR.Social

3. **Démarrer le bot** :
   - Cliquez sur "Start Bot"
   - Le bot commencera à récupérer et exécuter les ordres

4. **Surveiller** :
   - Les statistiques s'affichent en temps réel
   - Les logs montrent l'activité du bot

## API Endpoints

- `GET /api/status` - État actuel du bot
- `POST /api/start` - Démarrer le bot (body: `{ serviceId, instagramUsername }`)
- `POST /api/stop` - Arrêter le bot
- `GET /api/services` - Liste des services disponibles
- `POST /api/link-account` - Lier un compte Instagram (body: `{ username }`)

## Note Importante

Le bot actuellement simule les actions Instagram. Pour une implémentation complète, vous devez intégrer une vraie API Instagram (comme l'Instagram Graph API de Meta ou une solution de scraping légale).

## Workflow PR.Social

1. Lier les comptes Instagram via `/accounts/add`
2. Récupérer les services disponibles via `/services`
3. Prendre des ordres via `/getOrders`
4. Exécuter l'action (follow/like) sur Instagram
5. Rapporter la complétion via `/report`

## Limites

- 60 requêtes/minute par clé API
- 50 000 requêtes/jour par clé
- 25 000 tâches complétées/jour par clé
- 500 comptes actifs maximum par clé
- Chaque ordre doit être rapporté dans les 600 secondes
