# Quick setup

Two ways to start: clone and install, or create the repository yourself and
push it. Both end at the same one-command install.

## 1. Clone and install

```bash
git clone https://github.com/azurebluezone/md.git
cd md
export GEMINI_API_KEY=your-key        # only API keys come from the environment
bash install.sh
```

The installer builds `build/`, writes the MCP configs and starts the service.
Nothing else needs a manual path.

## 2. Create a new file or upload an existing file

Every repository should include a `README`, a `LICENSE`, and a `.gitignore`.
This repository already ships all three, so a fresh workspace only needs them
copied in.

## 3. create a new repository on the command line

```bash
echo "# md" >> README.md
git init
git add README.md
git commit -m "first commit"
git branch -M main
git remote add origin https://github.com/azurebluezone/md.git
git push -u origin main
```

To push an existing repository from the command line:

```bash
git remote add origin https://github.com/azurebluezone/md.git
git branch -M main
git push -u origin main
```

## 4. Push and install

এরপর এই রিমোটে পুশ করবি, তারপর সার্ভারে বা লোকাল মেশিনে শুধু এক কমান্ড:

```bash
bash install.sh
```

পূর্বে যেটা যা ছিল ওগুলো বাদ দিবি সব; অর্থাৎ অন্য কোনো হার্ডকোডেড পাথ বা পুরোনো
পোর্টের উপর নির্ভর করা যাবে না। ইনস্টলার নিজেই `.env`, `.missionbarisal` এবং
`opencode.json` নতুন পোর্ট দিয়ে আবার লিখে দেয়, আর শুধু `build/start.js` চালায়।

## 5. Add the MCP connection

- JetBrains: Settings, Tools, AI Assistant, Model Context Protocol (MCP), Add,
  HTTP, then paste `config/jetbrains.local.json`.
- OpenCode: the generated project `opencode.json` is picked up automatically.

Verify:

```bash
bash script/verify-install.sh
```
