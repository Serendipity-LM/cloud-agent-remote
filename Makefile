.PHONY: test build web android docker rebuild protocol

test:
	node --test deploy/configure-opencode.test.mjs
	cd server && npm test
	cd web && npm test

build:
	cd server && npm run build
	cd web && npm run build

web:
	cd web && npm run dev

android:
	cd web && rm -rf android && npx cap add android && npm run android:debug

docker:
	docker compose build

rebuild:
	docker compose up -d --build --force-recreate

protocol:
	./scripts/check-codex-protocol.sh
