#!/bin/bash
set -e

echo "=== ClawHuddle Setup ==="

# Check prerequisites
command -v node >/dev/null 2>&1 || { echo "Error: Node.js is required"; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "Error: Docker is required"; exit 1; }

# Create data directories with owner-only permissions on the data root
umask 0077
mkdir -p -m 700 data
chmod 700 data
mkdir -p data/skills data/users data/gateways

# Copy env if not exists
if [ ! -f .env ]; then
  cp .env.example .env
  # Fill in the API token signing secret so web and api agree out of the box
  sed -i.bak "s/^API_AUTH_SECRET=$/API_AUTH_SECRET=$(openssl rand -hex 32)/" .env && rm -f .env.bak
  echo "Created .env — please edit it with your credentials"
fi

# Install dependencies
npm install

# Run database migration
npm run db:migrate

# Build gateway Docker image
echo "Building gateway Docker image..."
docker build -t clawhuddle-gateway:local docker/gateway/

echo ""
echo "=== Setup complete ==="
echo "Next steps:"
echo "  1. Edit .env with your Google OAuth credentials"
echo "  2. Run: npm run create-admin -- your@email.com"
echo "  3. Run: npm run dev"
