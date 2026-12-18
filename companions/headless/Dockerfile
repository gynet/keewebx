FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
WORKDIR /app
COPY --chmod=0444 dist/cli.js ./cli.js
USER bun
ENTRYPOINT ["bun", "/app/cli.js"]
CMD ["start", "/state/store", "--data-dir", "/data/store"]
