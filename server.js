const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs').promises;
const crypto = require('crypto');
const multer = require('multer');
const QRCode = require('qrcode');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');

// Определяем пути для данных
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(__dirname, 'uploads');
const QR_DIR = path.join(__dirname, 'public', 'qrcodes');

const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const GROUPS_FILE = path.join(DATA_DIR, 'groups.json');
const CHATS_FILE = path.join(DATA_DIR, 'chats.json');
const INVITES_FILE = path.join(DATA_DIR, 'invites.json');
const QR_SESSIONS_FILE = path.join(DATA_DIR, 'qr_sessions.json');

// Создаем необходимые директории
async function ensureDirectories() {
    const dirs = [DATA_DIR, UPLOADS_DIR, QR_DIR, path.join(UPLOADS_DIR, 'avatars'), path.join(UPLOADS_DIR, 'files')];
    for (const dir of dirs) {
        try {
            await fs.access(dir);
        } catch {
            await fs.mkdir(dir, { recursive: true });
        }
    }
}

// Настройка multer
const storage = multer.diskStorage({
    destination: async (req, file, cb) => {
        const type = file.fieldname === 'avatar' ? 'avatars' : 'files';
        const dir = path.join(UPLOADS_DIR, type);
        try {
            await fs.mkdir(dir, { recursive: true });
        } catch (e) {}
        cb(null, dir);
    },
    filename: (req, file, cb) => {
        const uniqueName = Date.now() + '-' + crypto.randomBytes(8).toString('hex');
        const ext = path.extname(file.originalname);
        cb(null, uniqueName + ext);
    }
});

const upload = multer({ 
    storage,
    limits: { fileSize: 50 * 1024 * 1024 }
});

// Хранилище данных
let messageHistory = [];
const clients = new Map();
let users = new Map();
let groups = new Map();
let chats = new Map();
let invites = new Map();
let qrSessions = new Map();

// Загрузка данных
async function loadData() {
    try {
        await ensureDirectories();
        
        const files = [
            { file: MESSAGES_FILE, default: { messages: [] } },
            { file: USERS_FILE, default: {} },
            { file: GROUPS_FILE, default: {} },
            { file: CHATS_FILE, default: {} },
            { file: INVITES_FILE, default: {} },
            { file: QR_SESSIONS_FILE, default: {} }
        ];
        
        for (const { file, default: def } of files) {
            try {
                await fs.access(file);
            } catch {
                await fs.writeFile(file, JSON.stringify(def, null, 2));
            }
        }
        
        const msgData = JSON.parse(await fs.readFile(MESSAGES_FILE, 'utf8'));
        messageHistory = msgData.messages || [];
        
        const userData = JSON.parse(await fs.readFile(USERS_FILE, 'utf8'));
        users = new Map(Object.entries(userData));
        
        const groupsData = JSON.parse(await fs.readFile(GROUPS_FILE, 'utf8'));
        groups = new Map(Object.entries(groupsData));
        
        const chatsData = JSON.parse(await fs.readFile(CHATS_FILE, 'utf8'));
        chats = new Map(Object.entries(chatsData));
        
        const invData = JSON.parse(await fs.readFile(INVITES_FILE, 'utf8'));
        invites = new Map(Object.entries(invData));
        
        const qrData = JSON.parse(await fs.readFile(QR_SESSIONS_FILE, 'utf8'));
        const now = Date.now();
        qrSessions = new Map();
        Object.entries(qrData).forEach(([id, session]) => {
            if (now - session.createdAt < 5 * 60 * 1000) {
                qrSessions.set(id, session);
            }
        });
        
        console.log('📦 Данные загружены');
        console.log(`👥 Пользователей: ${users.size}`);
        console.log(`👥 Групп: ${groups.size}`);
        console.log(`💬 Чатов: ${chats.size}`);
    } catch (error) {
        console.error('❌ Ошибка загрузки данных:', error);
    }
}

async function saveUsers() {
    try {
        await fs.writeFile(USERS_FILE, JSON.stringify(Object.fromEntries(users), null, 2));
    } catch (e) {}
}

async function saveGroups() {
    try {
        await fs.writeFile(GROUPS_FILE, JSON.stringify(Object.fromEntries(groups), null, 2));
    } catch (e) {}
}

async function saveChats() {
    try {
        await fs.writeFile(CHATS_FILE, JSON.stringify(Object.fromEntries(chats), null, 2));
    } catch (e) {}
}

async function saveInvites() {
    try {
        await fs.writeFile(INVITES_FILE, JSON.stringify(Object.fromEntries(invites), null, 2));
    } catch (e) {}
}

async function saveMessages() {
    try {
        await fs.writeFile(MESSAGES_FILE, JSON.stringify({ messages: messageHistory.slice(-2000) }, null, 2));
    } catch (e) {}
}

async function saveQRSessions() {
    try {
        const sessions = Object.fromEntries(qrSessions);
        await fs.writeFile(QR_SESSIONS_FILE, JSON.stringify(sessions, null, 2));
    } catch (e) {}
}

async function generateQRCode(data, filename) {
    try {
        const qrPath = path.join(QR_DIR, filename);
        await QRCode.toFile(qrPath, data, {
            width: 300,
            margin: 2,
            color: { dark: '#3390ec', light: '#ffffff' }
        });
        return `/qrcodes/${filename}`;
    } catch (error) {
        console.error('QR error:', error);
        return null;
    }
}

// Middleware
app.use(express.json());
app.use('/uploads', express.static(UPLOADS_DIR));
app.use('/qrcodes', express.static(QR_DIR));
app.use(express.static(path.join(__dirname, 'public')));

// CORS для разработки
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', '*');
    res.header('Access-Control-Allow-Methods', '*');
    next();
});

const authenticateToken = (req, res, next) => {
    const token = req.headers['authorization']?.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Требуется авторизация' });
    
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        req.userId = decoded.userId;
        next();
    } catch {
        res.status(403).json({ error: 'Недействительный токен' });
    }
};

// ========== API ==========

// QR авторизация
app.post('/api/auth/qr/generate', async (req, res) => {
    const sessionId = crypto.randomBytes(16).toString('hex');
    const session = {
        id: sessionId,
        status: 'pending',
        createdAt: Date.now(),
        userId: null
    };
    
    qrSessions.set(sessionId, session);
    await saveQRSessions();
    
    const qrData = JSON.stringify({ type: 'auth', sessionId, timestamp: Date.now() });
    const qrPath = await generateQRCode(qrData, `auth-${sessionId}.png`);
    
    res.json({ sessionId, qrCode: qrPath, expiresIn: 300 });
});

app.get('/api/auth/qr/status/:sessionId', (req, res) => {
    const session = qrSessions.get(req.params.sessionId);
    
    if (!session) return res.status(404).json({ error: 'Сессия не найдена' });
    if (Date.now() - session.createdAt > 5 * 60 * 1000) {
        qrSessions.delete(req.params.sessionId);
        return res.status(410).json({ error: 'Сессия истекла' });
    }
    
    if (session.status === 'confirmed' && session.userId) {
        const user = users.get(session.userId);
        if (user) {
            const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '30d' });
            qrSessions.delete(req.params.sessionId);
            
            res.json({
                status: 'confirmed',
                token,
                user: {
                    id: user.id,
                    username: user.username,
                    avatar: user.avatar,
                    bio: user.bio
                }
            });
            return;
        }
    }
    
    res.json({ status: session.status });
});

app.post('/api/auth/qr/confirm', authenticateToken, async (req, res) => {
    const { sessionId } = req.body;
    const session = qrSessions.get(sessionId);
    
    if (!session) return res.status(404).json({ error: 'Сессия не найдена' });
    if (Date.now() - session.createdAt > 5 * 60 * 1000) {
        qrSessions.delete(sessionId);
        return res.status(410).json({ error: 'Сессия истекла' });
    }
    
    session.status = 'confirmed';
    session.userId = req.userId;
    await saveQRSessions();
    
    res.json({ success: true });
});

// Регистрация
app.post('/api/auth/register', async (req, res) => {
    const { username, password } = req.body;
    
    if (!username || !password) {
        return res.status(400).json({ error: 'Логин и пароль обязательны' });
    }
    
    if (username.length < 3 || password.length < 6) {
        return res.status(400).json({ error: 'Логин минимум 3 символа, пароль минимум 6' });
    }
    
    const existingUser = Array.from(users.values()).find(u => u.username === username);
    if (existingUser) {
        return res.status(400).json({ error: 'Пользователь уже существует' });
    }
    
    const userId = crypto.randomBytes(16).toString('hex');
    const hashedPassword = await bcrypt.hash(password, 10);
    
    users.set(userId, {
        id: userId,
        username,
        password: hashedPassword,
        avatar: null,
        bio: '',
        createdAt: new Date().toISOString()
    });
    
    await saveUsers();
    
    const token = jwt.sign({ userId }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: { id: userId, username, avatar: null, bio: '' } });
});

// Вход
app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body;
    
    const user = Array.from(users.values()).find(u => u.username === username);
    if (!user) {
        return res.status(401).json({ error: 'Неверный логин или пароль' });
    }
    
    const validPassword = await bcrypt.compare(password, user.password);
    if (!validPassword) {
        return res.status(401).json({ error: 'Неверный логин или пароль' });
    }
    
    const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ 
        token, 
        user: { 
            id: user.id, 
            username: user.username, 
            avatar: user.avatar,
            bio: user.bio
        } 
    });
});

// Профиль
app.get('/api/auth/me', authenticateToken, (req, res) => {
    const user = users.get(req.userId);
    if (!user) {
        return res.status(404).json({ error: 'Пользователь не найден' });
    }
    
    res.json({
        id: user.id,
        username: user.username,
        avatar: user.avatar,
        bio: user.bio
    });
});

app.put('/api/users/profile', authenticateToken, async (req, res) => {
    const user = users.get(req.userId);
    if (!user) {
        return res.status(404).json({ error: 'Пользователь не найден' });
    }
    
    const { username, bio } = req.body;
    
    if (username && username !== user.username) {
        const existingUser = Array.from(users.values()).find(u => u.username === username && u.id !== req.userId);
        if (existingUser) {
            return res.status(400).json({ error: 'Имя уже занято' });
        }
        user.username = username;
    }
    
    if (bio !== undefined) user.bio = bio;
    
    await saveUsers();
    
    broadcastToUser(req.userId, {
        type: 'profile_updated',
        user: { id: user.id, username: user.username, avatar: user.avatar, bio: user.bio }
    });
    
    res.json({ id: user.id, username: user.username, avatar: user.avatar, bio: user.bio });
});

// Поиск
app.get('/api/users/search', authenticateToken, (req, res) => {
    const query = req.query.q?.toLowerCase() || '';
    const results = Array.from(users.values())
        .filter(u => u.username.toLowerCase().includes(query) && u.id !== req.userId)
        .map(u => ({ id: u.id, username: u.username, avatar: u.avatar, bio: u.bio }))
        .slice(0, 20);
    
    res.json(results);
});

// Загрузки
app.post('/api/upload/avatar', authenticateToken, upload.single('avatar'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Файл не загружен' });
    
    const user = users.get(req.userId);
    if (user) {
        user.avatar = `/uploads/avatars/${req.file.filename}`;
        await saveUsers();
        
        broadcastToUser(req.userId, {
            type: 'profile_updated',
            user: { id: user.id, username: user.username, avatar: user.avatar, bio: user.bio }
        });
    }
    
    res.json({ url: user.avatar });
});

app.post('/api/upload/file', authenticateToken, upload.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Файл не загружен' });
    
    res.json({ 
        url: `/uploads/files/${req.file.filename}`,
        name: req.file.originalname,
        size: req.file.size
    });
});

// Группы
app.post('/api/groups', authenticateToken, async (req, res) => {
    const { name, description, isPrivate } = req.body;
    const groupId = crypto.randomBytes(8).toString('hex');
    
    const group = {
        id: groupId,
        name,
        description,
        createdBy: req.userId,
        members: [req.userId],
        admins: [req.userId],
        createdAt: new Date().toISOString(),
        settings: { private: isPrivate || false, slowMode: false, slowModeDelay: 5 }
    };
    
    groups.set(groupId, group);
    await saveGroups();
    res.json(group);
});

app.get('/api/groups', authenticateToken, (req, res) => {
    const userGroups = Array.from(groups.values()).filter(g => g.members.includes(req.userId));
    res.json(userGroups);
});

app.get('/api/groups/:groupId', authenticateToken, (req, res) => {
    const group = groups.get(req.params.groupId);
    if (!group) return res.status(404).json({ error: 'Группа не найдена' });
    
    const members = group.members.map(memberId => {
        const user = users.get(memberId);
        return {
            id: user?.id,
            username: user?.username || 'Неизвестный',
            avatar: user?.avatar,
            isAdmin: group.admins.includes(memberId)
        };
    });
    
    res.json({ ...group, members });
});

app.put('/api/groups/:groupId', authenticateToken, async (req, res) => {
    const group = groups.get(req.params.groupId);
    if (!group) return res.status(404).json({ error: 'Группа не найдена' });
    if (!group.admins.includes(req.userId)) return res.status(403).json({ error: 'Нет прав' });
    
    Object.assign(group, req.body);
    await saveGroups();
    res.json(group);
});

app.delete('/api/groups/:groupId', authenticateToken, async (req, res) => {
    const group = groups.get(req.params.groupId);
    if (!group) return res.status(404).json({ error: 'Группа не найдена' });
    if (!group.admins.includes(req.userId)) return res.status(403).json({ error: 'Нет прав' });
    
    groups.delete(req.params.groupId);
    await saveGroups();
    res.json({ success: true });
});

// Чаты
app.post('/api/chats', authenticateToken, async (req, res) => {
    const { userId } = req.body;
    if (!users.has(userId)) return res.status(404).json({ error: 'Пользователь не найден' });
    
    const existingChat = Array.from(chats.values()).find(c => 
        c.type === 'private' && c.participants.includes(req.userId) && c.participants.includes(userId)
    );
    
    if (existingChat) return res.json(existingChat);
    
    const chatId = crypto.randomBytes(8).toString('hex');
    const chat = { id: chatId, type: 'private', participants: [req.userId, userId], createdAt: new Date().toISOString() };
    
    chats.set(chatId, chat);
    await saveChats();
    res.json(chat);
});

app.get('/api/chats', authenticateToken, (req, res) => {
    const userChats = Array.from(chats.values())
        .filter(c => c.participants.includes(req.userId))
        .map(chat => {
            const otherId = chat.participants.find(id => id !== req.userId);
            const otherUser = users.get(otherId);
            return { ...chat, name: otherUser?.username || 'Неизвестный', avatar: otherUser?.avatar };
        });
    
    res.json(userChats);
});

// Приглашения
app.post('/api/invites/:groupId', authenticateToken, async (req, res) => {
    const { groupId } = req.params;
    const { expiresIn, maxUses } = req.body;
    
    const group = groups.get(groupId);
    if (!group) return res.status(404).json({ error: 'Группа не найдена' });
    
    const inviteCode = crypto.randomBytes(8).toString('hex');
    const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null;
    
    const invite = {
        code: inviteCode,
        groupId,
        createdBy: req.userId,
        createdAt: new Date().toISOString(),
        expiresAt,
        maxUses: maxUses || 0,
        uses: 0
    };
    
    invites.set(inviteCode, invite);
    await saveInvites();
    
    const host = req.get('host');
    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const inviteUrl = `${protocol}://${host}/invite/${inviteCode}`;
    const qrPath = await generateQRCode(inviteUrl, `invite-${inviteCode}.png`);
    
    res.json({ inviteCode, url: inviteUrl, qrCode: qrPath });
});

app.get('/api/invites/:code', (req, res) => {
    const invite = invites.get(req.params.code);
    if (!invite) return res.status(404).json({ error: 'Приглашение не найдено' });
    
    if (invite.expiresAt && new Date(invite.expiresAt) < new Date()) {
        invites.delete(req.params.code);
        return res.status(410).json({ error: 'Приглашение истекло' });
    }
    
    if (invite.maxUses && invite.uses >= invite.maxUses) {
        return res.status(410).json({ error: 'Приглашение недействительно' });
    }
    
    res.json({ group: groups.get(invite.groupId) });
});

app.post('/api/invites/:code/join', authenticateToken, async (req, res) => {
    const invite = invites.get(req.params.code);
    if (!invite) return res.status(404).json({ error: 'Приглашение не найдено' });
    
    const group = groups.get(invite.groupId);
    if (!group.members.includes(req.userId)) {
        group.members.push(req.userId);
        await saveGroups();
    }
    
    invite.uses++;
    await saveInvites();
    
    res.json({ success: true, group });
});

app.get('/invite/:code', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// WebSocket
wss.on('connection', (ws) => {
    let userData = null;
    let currentChat = null;
    let lastMessageTime = 0;
    let authenticated = false;

    ws.on('message', async (message) => {
        try {
            const data = JSON.parse(message);
            
            if (data.type === 'auth') {
                try {
                    const decoded = jwt.verify(data.token, JWT_SECRET);
                    const user = users.get(decoded.userId);
                    
                    if (!user) {
                        ws.send(JSON.stringify({ type: 'error', content: 'Пользователь не найден' }));
                        return;
                    }
                    
                    userData = { username: user.username, id: user.id, avatar: user.avatar };
                    authenticated = true;
                    clients.set(ws, userData);
                    
                    ws.send(JSON.stringify({ type: 'auth_success', user: userData }));
                    
                    const userGroups = Array.from(groups.values()).filter(g => g.members.includes(userData.id));
                    const userChats = Array.from(chats.values())
                        .filter(c => c.participants.includes(userData.id))
                        .map(chat => {
                            const otherId = chat.participants.find(id => id !== userData.id);
                            const otherUser = users.get(otherId);
                            return { ...chat, name: otherUser?.username, avatar: otherUser?.avatar };
                        });
                    
                    ws.send(JSON.stringify({ type: 'groups_and_chats', groups: userGroups, chats: userChats }));
                } catch (e) {
                    ws.send(JSON.stringify({ type: 'error', content: 'Недействительный токен' }));
                }
                return;
            }
            
            if (!authenticated) {
                ws.send(JSON.stringify({ type: 'error', content: 'Требуется авторизация' }));
                return;
            }
            
            switch(data.type) {
                case 'create_group':
                    const group = {
                        id: crypto.randomBytes(8).toString('hex'),
                        name: data.name,
                        description: data.description,
                        createdBy: userData.id,
                        members: [userData.id],
                        admins: [userData.id],
                        createdAt: new Date().toISOString(),
                        settings: { private: data.isPrivate || false, slowMode: false, slowModeDelay: 5 }
                    };
                    groups.set(group.id, group);
                    await saveGroups();
                    broadcastToUser(userData.id, { type: 'group_created', group });
                    break;

                case 'create_chat':
                    const otherId = data.userId;
                    if (!users.has(otherId)) break;
                    
                    const existingChat = Array.from(chats.values()).find(c => 
                        c.type === 'private' && c.participants.includes(userData.id) && c.participants.includes(otherId)
                    );
                    
                    if (existingChat) {
                        broadcastToUser(userData.id, { type: 'chat_created', chat: { ...existingChat, name: users.get(otherId)?.username, avatar: users.get(otherId)?.avatar } });
                        break;
                    }
                    
                    const chatId = crypto.randomBytes(8).toString('hex');
                    const newChat = { id: chatId, type: 'private', participants: [userData.id, otherId], createdAt: new Date().toISOString() };
                    chats.set(chatId, newChat);
                    await saveChats();
                    
                    broadcastToUser(userData.id, { type: 'chat_created', chat: { ...newChat, name: users.get(otherId)?.username, avatar: users.get(otherId)?.avatar } });
                    break;

                case 'join_chat':
                    currentChat = data.chatId;
                    const chatMessages = messageHistory.filter(m => m.chatId === data.chatId).slice(-50);
                    ws.send(JSON.stringify({ type: 'history', messages: chatMessages }));
                    
                    const chat = chats.get(data.chatId);
                    if (chat?.type === 'private') {
                        const otherUserId = chat.participants.find(id => id !== userData.id);
                        const otherUser = users.get(otherUserId);
                        const otherClient = Array.from(clients.entries()).find(([_, u]) => u.id === otherUserId)?.[0];
                        ws.send(JSON.stringify({ type: 'chat_info', chat: { ...chat, name: otherUser?.username, avatar: otherUser?.avatar, isOnline: !!otherClient } }));
                    }
                    break;

                case 'join_group':
                    if (data.groupId) {
                        const targetGroup = groups.get(data.groupId);
                        if (targetGroup && !targetGroup.members.includes(userData.id)) {
                            targetGroup.members.push(userData.id);
                            await saveGroups();
                        }
                        
                        currentChat = data.groupId;
                        const groupMessages = messageHistory.filter(m => m.chatId === data.groupId).slice(-50);
                        ws.send(JSON.stringify({ type: 'history', messages: groupMessages }));
                        
                        broadcastToChat(data.groupId, { type: 'system', content: `${userData.username} присоединился` }, ws);
                        broadcastChatMembers(data.groupId);
                    }
                    break;

                case 'update_group':
                    const targetGroup = groups.get(data.groupId);
                    if (targetGroup && targetGroup.admins.includes(userData.id)) {
                        Object.assign(targetGroup, data.updates);
                        await saveGroups();
                        broadcastToChat(data.groupId, { type: 'group_updated', group: targetGroup });
                    }
                    break;

                case 'message':
                    if (currentChat) {
                        const isGroup = groups.has(currentChat);
                        const targetEntity = isGroup ? groups.get(currentChat) : chats.get(currentChat);
                        
                        if (isGroup && targetEntity?.settings?.slowMode) {
                            const now = Date.now();
                            if (now - lastMessageTime < targetEntity.settings.slowModeDelay * 1000) {
                                ws.send(JSON.stringify({ type: 'error', content: `Подождите ${targetEntity.settings.slowModeDelay} сек.` }));
                                return;
                            }
                            lastMessageTime = now;
                        }
                        
                        const messageData = {
                            type: data.fileUrl ? 'file' : 'message',
                            username: userData.username,
                            userId: userData.id,
                            avatar: userData.avatar,
                            content: data.content,
                            chatId: currentChat,
                            fileUrl: data.fileUrl,
                            fileName: data.fileName,
                            fileSize: data.fileSize,
                            reactions: {}
                        };
                        
                        const savedMessage = {
                            ...messageData,
                            id: Date.now().toString(36) + crypto.randomBytes(4).toString('hex'),
                            timestamp: new Date().toISOString()
                        };
                        
                        messageHistory.push(savedMessage);
                        if (messageHistory.length > 2000) messageHistory = messageHistory.slice(-2000);
                        await saveMessages();
                        
                        broadcastToChat(currentChat, savedMessage);
                    }
                    break;

                case 'edit_message':
                    const msgIndex = messageHistory.findIndex(m => m.id === data.messageId);
                    if (msgIndex !== -1 && messageHistory[msgIndex].userId === userData.id) {
                        messageHistory[msgIndex].content = data.newContent;
                        messageHistory[msgIndex].edited = true;
                        await saveMessages();
                        broadcastToChat(currentChat, { type: 'message_edited', messageId: data.messageId, newContent: data.newContent });
                    }
                    break;

                case 'delete_message':
                    const delIndex = messageHistory.findIndex(m => m.id === data.messageId);
                    if (delIndex !== -1) {
                        const msg = messageHistory[delIndex];
                        const isGroup = groups.has(msg.chatId);
                        const targetEntity = isGroup ? groups.get(msg.chatId) : chats.get(msg.chatId);
                        
                        if (msg.userId === userData.id || (isGroup && targetEntity?.admins?.includes(userData.id))) {
                            messageHistory.splice(delIndex, 1);
                            await saveMessages();
                            broadcastToChat(msg.chatId, { type: 'message_deleted', messageId: data.messageId });
                        }
                    }
                    break;

                case 'add_reaction':
                    const msg = messageHistory.find(m => m.id === data.messageId);
                    if (msg) {
                        if (!msg.reactions) msg.reactions = {};
                        if (!msg.reactions[data.emoji]) msg.reactions[data.emoji] = [];
                        
                        if (!msg.reactions[data.emoji].includes(userData.id)) {
                            msg.reactions[data.emoji].push(userData.id);
                        } else {
                            msg.reactions[data.emoji] = msg.reactions[data.emoji].filter(id => id !== userData.id);
                            if (msg.reactions[data.emoji].length === 0) delete msg.reactions[data.emoji];
                        }
                        
                        await saveMessages();
                        broadcastToChat(msg.chatId, { type: 'reaction_updated', messageId: data.messageId, reactions: msg.reactions });
                    }
                    break;
            }
        } catch (e) {
            console.error('WebSocket error:', e);
        }
    });

    ws.on('close', () => {
        if (userData && currentChat) {
            broadcastToChat(currentChat, { type: 'system', content: `${userData.username} покинул чат` });
        }
        clients.delete(ws);
        if (currentChat) broadcastChatMembers(currentChat);
    });
});

function broadcastToChat(chatId, data, excludeWs = null) {
    const message = JSON.stringify(data);
    clients.forEach((user, client) => {
        if (client !== excludeWs && client.readyState === WebSocket.OPEN) {
            client.send(message);
        }
    });
}

function broadcastToUser(userId, data) {
    const message = JSON.stringify(data);
    clients.forEach((user, client) => {
        if (user.id === userId && client.readyState === WebSocket.OPEN) {
            client.send(message);
        }
    });
}

function broadcastChatMembers(chatId) {
    const isGroup = groups.has(chatId);
    const entity = isGroup ? groups.get(chatId) : chats.get(chatId);
    if (!entity) return;
    
    const members = Array.from(clients.values())
        .filter(u => entity.participants?.includes(u.id) || entity.members?.includes(u.id))
        .map(u => ({ username: u.username, id: u.id, avatar: u.avatar }));
    
    broadcastToChat(chatId, { type: 'members', members });
}

// Очистка старых QR кодов
setInterval(async () => {
    try {
        const files = await fs.readdir(QR_DIR);
        const now = Date.now();
        for (const file of files) {
            const filePath = path.join(QR_DIR, file);
            const stats = await fs.stat(filePath);
            if (now - stats.mtimeMs > 60 * 60 * 1000) {
                await fs.unlink(filePath);
            }
        }
    } catch (e) {}
}, 60 * 60 * 1000);

// Запуск
loadData().then(() => {
    server.listen(PORT, () => {
        console.log(`🚀 NeoHub запущен на порту ${PORT}`);
        console.log(`🌐 http://localhost:${PORT}`);
    });
});

process.on('SIGINT', async () => {
    console.log('👋 Завершение...');
    await saveMessages();
    await saveUsers();
    await saveGroups();
    await saveChats();
    await saveInvites();
    await saveQRSessions();
    process.exit(0);
});