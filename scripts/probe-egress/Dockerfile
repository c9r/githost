FROM node:24-slim
ARG STAMP
LABEL probe.stamp=$STAMP
RUN echo "$STAMP" > /stamp
COPY probe.ts /probe.ts
CMD ["node", "/probe.ts"]
