module.exports = {
  apps: [
    {
      name: "matrix-file-bot",
      script: "bot.js",
      cwd: ".",
      autorestart: true,
      watch: false,
      max_restarts: 10,
      restart_delay: 2000,
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};
