[Unit]
Description=Mission Barisal MCP gateway (built artifact)
After=network-online.target

[Service]
Type=simple
WorkingDirectory={{INSTALL_DIR}}/build
EnvironmentFile={{INSTALL_DIR}}/.env
ExecStart={{NODE_BIN}} {{INSTALL_DIR}}/build/start.js --start-all -s
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
