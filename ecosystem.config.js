module.exports = {
  apps: [{
    name: "video-downloader-backend",
    script: "./server.js",
    instances: "max", // Scale across all available CPU cores
    exec_mode: "cluster",
    watch: false,
    max_memory_restart: "2G",
    env: {
      NODE_ENV: "production",
      PORT: 5000,
      PROXY_URL: "" // Format: http://user:pass@ip:port
    }
  }]
}
