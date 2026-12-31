FROM node:24-bookworm-slim AS frontend
WORKDIR /build
COPY frontend/package*.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

FROM maven:3.9-eclipse-temurin-21 AS backend
WORKDIR /build
COPY backend/pom.xml ./
COPY backend/src/ ./src/
RUN mvn --batch-mode --no-transfer-progress -DskipTests package

FROM eclipse-temurin:21-jre
WORKDIR /app
COPY --from=backend /build/target/backend-0.1.0-SNAPSHOT.jar /app/app.jar
COPY --from=frontend --chown=10001:10001 /build/dist/ /app/public/
COPY scripts/start-release.sh /app/start-release.sh
RUN cp /app/public/index.html /app/index.template.html
ENV SESSION_COOKIE_SECURE=true REMINDER_SCHEDULER_ENABLED=false EXTRACTION_OPENROUTER_PHOTO_ENABLED=true
EXPOSE 8080
USER 10001:10001
ENTRYPOINT ["sh", "/app/start-release.sh"]
