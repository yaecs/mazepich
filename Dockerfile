# Образ без сборщика: только Node.js и системный Tesseract для локального OCR.
FROM node:20-alpine

RUN apk add --no-cache tesseract-ocr tesseract-ocr-data-eng tesseract-ocr-data-rus

WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY index.html styles.css openapi.json ./
COPY js ./js
RUN mkdir -p /app/data && chown -R node:node /app/data

ENV PORT=8080 \
    DATA_FILE=/app/data/store.json \
    OCR_ENGINE=tesseract \
    OCR_LANGS=rus+eng

USER node
EXPOSE 8080
CMD ["node", "server.js"]
