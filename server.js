import express from "express";
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import { createServer } from "http";
import { Server } from "socket.io";
import qrcode from "qrcode";
import pino from "pino";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer);

let sock;
let qrCodeData = null;
let pairingCode = null;
let connectionStatus = "disconnected";

app.use(express.static("public"));
app.use(express.json());

// Serve login page
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Initialize WhatsApp connection
async function connectToWhatsApp(usePairingCode = false, phoneNumber = null) {
  try {
    const { state, saveCreds } = await useMultiFileAuthState(
      "auth_info_baileys"
    );

    // Get latest version
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: "silent" }),
      browser: ["Chrome (Linux)", "", ""],
      syncFullHistory: false,
      markOnlineOnConnect: true,
      defaultQueryTimeoutMs: undefined,
    });

    sock.ev.on("creds.update", saveCreds);

    // Request pairing code if needed
    if (usePairingCode && phoneNumber && !sock.authState.creds.registered) {
      try {
        const code = await sock.requestPairingCode(phoneNumber);
        pairingCode = code;
        connectionStatus = "pairing_code_ready";
        io.emit("pairingCode", code);
        console.log("Pairing code:", code);
      } catch (err) {
        console.error("Failed to request pairing code:", err);
        io.emit("error", { message: "Failed to generate pairing code" });
      }
    }

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !usePairingCode) {
        // Generate QR code
        try {
          qrCodeData = await qrcode.toDataURL(qr);
          connectionStatus = "qr_ready";
          io.emit("qr", qrCodeData);
          console.log("QR Code generated");
        } catch (err) {
          console.error("QR generation error:", err);
        }
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        console.log(
          "Connection closed. Status:",
          statusCode,
          "Reason:",
          lastDisconnect?.error?.data
        );

        connectionStatus = "disconnected";
        qrCodeData = null;
        pairingCode = null;
        io.emit("status", { status: "disconnected" });

        // Don't auto-reconnect on 405 errors
        if (statusCode === 405) {
          console.log(
            "Connection rejected (405). Please try pairing code method or wait a few minutes."
          );
          io.emit("error", {
            message: "Connection rejected. Try using pairing code instead.",
          });
          return;
        }

        // Reconnect dengan delay untuk error lain
        if (shouldReconnect) {
          console.log("Reconnecting in 5 seconds...");
          setTimeout(() => {
            connectToWhatsApp(usePairingCode, phoneNumber);
          }, 5000);
        }
      } else if (connection === "open") {
        console.log("WhatsApp Connected!");
        connectionStatus = "connected";
        qrCodeData = null;
        pairingCode = null;

        const user = sock.user;
        io.emit("status", {
          status: "connected",
          user: {
            id: user.id,
            name: user.name || user.verifiedName || "User",
          },
        });
      } else if (connection === "connecting") {
        console.log("Connecting to WhatsApp...");
        connectionStatus = "connecting";
        io.emit("status", { status: "connecting" });
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type === "notify") {
        const msg = messages[0];
        console.log("New message:", msg);

        // Echo bot example
        if (!msg.key.fromMe && msg.message?.conversation) {
          await sock.sendMessage(msg.key.remoteJid, {
            text: `Echo: ${msg.message.conversation}`,
          });
        }
      }
    });
  } catch (error) {
    console.error("Connection error:", error);
    io.emit("error", { message: error.message });
  }
}

// API Endpoints
app.post("/api/connect", async (req, res) => {
  try {
    const { method, phoneNumber } = req.body;

    if (connectionStatus !== "disconnected") {
      return res.json({
        success: true,
        message: "Already connecting or connected",
      });
    }

    if (method === "pairing" && phoneNumber) {
      // Validate phone number
      const cleanNumber = phoneNumber.replace(/\D/g, "");
      if (cleanNumber.length < 10) {
        return res
          .status(400)
          .json({ success: false, error: "Invalid phone number" });
      }

      await connectToWhatsApp(true, cleanNumber);
      res.json({
        success: true,
        message: "Generating pairing code...",
        method: "pairing",
      });
    } else {
      await connectToWhatsApp(false);
      res.json({
        success: true,
        message: "Generating QR code...",
        method: "qr",
      });
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/status", (req, res) => {
  res.json({
    status: connectionStatus,
    qr: qrCodeData,
    pairingCode: pairingCode,
  });
});

app.post("/api/send-message", async (req, res) => {
  try {
    const { number, message } = req.body;

    if (!number || !message) {
      return res
        .status(400)
        .json({ success: false, error: "Number and message required" });
    }

    if (connectionStatus !== "connected") {
      return res
        .status(400)
        .json({ success: false, error: "WhatsApp not connected" });
    }

    const jid = number.includes("@s.whatsapp.net")
      ? number
      : `${number}@s.whatsapp.net`;
    await sock.sendMessage(jid, { text: message });

    res.json({ success: true, message: "Message sent successfully" });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post("/api/logout", async (req, res) => {
  try {
    if (sock) {
      await sock.logout();
      connectionStatus = "disconnected";
      res.json({ success: true, message: "Logged out successfully" });
    } else {
      res.json({ success: false, error: "Not connected" });
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Socket.IO connection
io.on("connection", (socket) => {
  console.log("Client connected");

  // Send current status to newly connected client
  socket.emit("status", { status: connectionStatus });
  if (qrCodeData && connectionStatus === "qr_ready") {
    socket.emit("qr", qrCodeData);
  }
  if (pairingCode && connectionStatus === "pairing_code_ready") {
    socket.emit("pairingCode", pairingCode);
  }

  socket.on("disconnect", () => {
    console.log("Client disconnected");
  });
});

const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log(`Use pairing code method if QR code doesn't work`);
});
