# GitHub Deployment — context_window

This is a **full-stack app**: a FastAPI backend (`backend/`, entry `backend/main.py`)
and a React/Vite frontend (`frontend/`, build `vite build` → `frontend/dist/`).

GitHub can host the **frontend** directly (GitHub Pages, static) and **build/publish
the backend container** (GitHub Container Registry). A live API server still needs a
runtime host — Pages serves static files only.

---

## 1. Prerequisites
- Push this project to its own GitHub repo (`gh repo create context_window --source=. --private --push`).
- In the repo: **Settings → Pages → Build and deployment → Source: GitHub Actions**.

## 2. Frontend → GitHub Pages

Set the Vite base path to your repo name so asset URLs resolve under
`https://<user>.github.io/context_window/`. In `frontend/vite.config.js`:

```js
export default defineConfig({
  base: '/context_window/',
  // ...existing config
})
```

Point the frontend at your deployed API via an env var (`frontend/.env.production`):
```
VITE_API_BASE=https://your-api-host.example.com
```

Workflow — `.github/workflows/deploy-frontend.yml`:
```yaml
name: Deploy frontend to Pages
on:
  push: { branches: [main] }
permissions: { contents: read, pages: write, id-token: write }
jobs:
  build:
    runs-on: ubuntu-latest
    defaults: { run: { working-directory: frontend } }
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: '20', cache: 'npm', cache-dependency-path: frontend/package-lock.json }
      - run: npm ci
      - run: npm run build
      - uses: actions/upload-pages-artifact@v3
        with: { path: frontend/dist }
  deploy:
    needs: build
    runs-on: ubuntu-latest
    environment: { name: github-pages, url: '${{ steps.deployment.outputs.page_url }}' }
    steps:
      - id: deployment
        uses: actions/deploy-pages@v4
```

## 3. Backend → GitHub Container Registry (GHCR)

GitHub Pages cannot run Python. Build the API as a container image and publish it to
GHCR; deploy that image to any host (Railway, Fly.io, a VM, ECS).

Add `backend/Dockerfile`:
```dockerfile
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
EXPOSE 8000
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
```

Workflow — `.github/workflows/backend-image.yml`:
```yaml
name: Build backend image
on:
  push: { branches: [main], paths: ['backend/**'] }
permissions: { contents: read, packages: write }
jobs:
  image:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: docker/login-action@v3
        with: { registry: ghcr.io, username: '${{ github.actor }}', password: '${{ secrets.GITHUB_TOKEN }}' }
      - uses: docker/build-push-action@v6
        with:
          context: backend
          push: true
          tags: ghcr.io/${{ github.repository_owner }}/context_window-api:latest
```

Pull and run anywhere: `docker run -p 8000:8000 ghcr.io/<owner>/context_window-api:latest`.

## 4. Checklist
- [ ] `base` set in `frontend/vite.config.js`
- [ ] `VITE_API_BASE` points at the deployed backend
- [ ] Pages source = GitHub Actions
- [ ] CORS in `backend/main.py` allows the Pages origin
