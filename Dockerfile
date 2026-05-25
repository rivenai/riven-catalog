FROM node:20-alpine
WORKDIR /app
COPY catalog.js .
EXPOSE 8700
CMD ["node", "catalog.js"]
