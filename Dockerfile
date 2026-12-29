FROM node:22-alpine

WORKDIR /app

# Kopieer alleen de benodigde bestanden (geen dependencies nodig)
COPY index.html server.js ./

ENV NODE_ENV=production
ENV PORT=8080
ENV GEMINI_MODEL=gemini-3-flash-preview

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/health || exit 1

USER node

CMD ["node", "server.js"]
