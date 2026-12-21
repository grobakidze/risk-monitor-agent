# Walking-skeleton agent image (AgentCore requires linux/arm64; CDK passes --platform linux/arm64).
FROM public.ecr.aws/docker/library/node:22-alpine
WORKDIR /app
COPY server.mjs ./
ENV PORT=8080 NODE_ENV=production
EXPOSE 8080
USER node
CMD ["node", "server.mjs"]
