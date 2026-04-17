const WebSocket = require('ws');

// Render assigns a PORT environment variable
const PORT = process.env.PORT || 8080;
const server = new WebSocket.Server({ port: PORT });

const rooms = new Map();
const clients = new Map();

const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['2','3','4','5','6','7','8','9','10','J','Q','K','A'];

function createDeck() {
    const deck = [];
    for (let s of SUITS) {
        for (let r of RANKS) {
            deck.push({ rank: r, suit: s });
        }
    }
    return shuffle(deck);
}

function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

class Room {
    constructor(code) {
        this.code = code;
        this.players = [];
        this.deck = [];
        this.communityCards = [];
        this.pot = 0;
        this.currentBet = 0;
        this.phase = 'lobby';
        this.dealerIdx = 0;
        this.currentTurn = null;
        this.handActive = false;
        this.smallBlind = 10;
        this.bigBlind = 20;
        this.lastActivity = Date.now();
    }

    addPlayer(playerId, name) {
        if (this.players.find(p => p.id === playerId)) return;
        this.players.push({
            id: playerId,
            name: name || 'player',
            stack: 1000,
            cards: [],
            currentBet: 0,
            folded: false
        });
    }

    removePlayer(playerId) {
        this.players = this.players.filter(p => p.id !== playerId);
        if (this.players.length === 0) {
            rooms.delete(this.code);
        }
    }

    startHand() {
        if (this.players.length < 2) return false;
        
        this.deck = createDeck();
        this.communityCards = [];
        this.pot = 0;
        this.currentBet = this.bigBlind;
        this.handActive = true;
        this.phase = 'preflop';
        
        this.players.forEach(p => {
            p.cards = [];
            p.folded = false;
            p.currentBet = 0;
        });
        
        // Post blinds
        const sbIdx = (this.dealerIdx + 1) % this.players.length;
        const bbIdx = (this.dealerIdx + 2) % this.players.length;
        
        const sb = this.players[sbIdx];
        const bb = this.players[bbIdx];
        
        const sbAmt = Math.min(sb.stack, this.smallBlind);
        const bbAmt = Math.min(bb.stack, this.bigBlind);
        
        sb.stack -= sbAmt;
        sb.currentBet = sbAmt;
        bb.stack -= bbAmt;
        bb.currentBet = bbAmt;
        
        this.pot = sbAmt + bbAmt;
        
        // Deal hole cards
        this.players.forEach(p => {
            if (p.stack > 0 || p.currentBet > 0) {
                p.cards = [this.deck.pop(), this.deck.pop()];
            }
        });
        
        // First to act: left of big blind
        let utg = (bbIdx + 1) % this.players.length;
        while (this.players[utg].folded || this.players[utg].stack === 0) {
            utg = (utg + 1) % this.players.length;
        }
        this.currentTurn = this.players[utg].id;
        
        return true;
    }

    handleAction(playerId, action, amount = 20) {
        const player = this.players.find(p => p.id === playerId);
        if (!player || this.currentTurn !== playerId || player.folded) return false;
        
        const toCall = this.currentBet - player.currentBet;
        
        if (action === 'fold') {
            player.folded = true;
        } else if (action === 'call') {
            const callAmt = Math.min(toCall, player.stack);
            player.stack -= callAmt;
            player.currentBet += callAmt;
            this.pot += callAmt;
        } else if (action === 'raise') {
            const total = toCall + amount;
            if (player.stack >= total) {
                player.stack -= total;
                player.currentBet += total;
                this.pot += total;
                this.currentBet = player.currentBet;
            }
        }
        
        this.nextTurn();
        return true;
    }

    nextTurn() {
        const activePlayers = this.players.filter(p => !p.folded && p.stack > 0);
        
        if (activePlayers.length === 1) {
            this.endHand();
            return;
        }
        
        const allBetsEqual = this.players.every(p => 
            p.folded || p.stack === 0 || p.currentBet === this.currentBet
        );
        
        if (allBetsEqual) {
            if (this.phase === 'preflop') {
                this.dealFlop();
            } else if (this.phase === 'flop') {
                this.dealTurn();
            } else if (this.phase === 'turn') {
                this.dealRiver();
            } else if (this.phase === 'river') {
                this.endHand();
                return;
            }
        }
        
        let nextIdx = (this.players.findIndex(p => p.id === this.currentTurn) + 1) % this.players.length;
        let loops = 0;
        while (loops < this.players.length && 
               (this.players[nextIdx].folded || this.players[nextIdx].stack === 0)) {
            nextIdx = (nextIdx + 1) % this.players.length;
            loops++;
        }
        
        if (loops < this.players.length) {
            this.currentTurn = this.players[nextIdx].id;
        }
    }

    dealFlop() {
        this.deck.pop(); // burn
        this.communityCards.push(this.deck.pop(), this.deck.pop(), this.deck.pop());
        this.phase = 'flop';
        this.resetBets();
    }

    dealTurn() {
        this.deck.pop(); // burn
        this.communityCards.push(this.deck.pop());
        this.phase = 'turn';
        this.resetBets();
    }

    dealRiver() {
        this.deck.pop(); // burn
        this.communityCards.push(this.deck.pop());
        this.phase = 'river';
        this.resetBets();
    }

    resetBets() {
        this.players.forEach(p => p.currentBet = 0);
        this.currentBet = 0;
        
        // First to act after flop: left of dealer
        let startIdx = (this.dealerIdx + 1) % this.players.length;
        while (this.players[startIdx].folded || this.players[startIdx].stack === 0) {
            startIdx = (startIdx + 1) % this.players.length;
        }
        this.currentTurn = this.players[startIdx].id;
    }

    endHand() {
        const activePlayers = this.players.filter(p => !p.folded);
        if (activePlayers.length > 0) {
            // Simple winner determination: highest card (for demo)
            const winner = activePlayers.reduce((a, b) => 
                handStrength(a) > handStrength(b) ? a : b
            );
            winner.stack += this.pot;
        }
        
        this.handActive = false;
        this.phase = 'lobby';
        this.pot = 0;
        this.currentBet = 0;
        this.players.forEach(p => {
            p.currentBet = 0;
            p.folded = false;
        });
        this.dealerIdx = (this.dealerIdx + 1) % this.players.length;
    }

    getClientState(playerId) {
        return {
            players: this.players.map(p => ({
                id: p.id,
                name: p.name,
                stack: p.stack,
                folded: p.folded,
                currentBet: p.currentBet,
                cards: p.id === playerId ? p.cards : []
            })),
            communityCards: this.communityCards,
            pot: this.pot,
            currentBet: this.currentBet,
            phase: this.phase,
            dealerIdx: this.dealerIdx,
            currentTurn: this.currentTurn,
            handActive: this.handActive
        };
    }
}

function handStrength(player) {
    if (!player.cards || player.cards.length === 0) return 0;
    let maxRank = 0;
    player.cards.forEach(c => {
        maxRank = Math.max(maxRank, RANKS.indexOf(c.rank));
    });
    return maxRank;
}

function generateCode() {
    return Math.random().toString(36).substring(2, 8).toUpperCase();
}

// Clean up inactive rooms periodically
setInterval(() => {
    const now = Date.now();
    rooms.forEach((room, code) => {
        if (now - room.lastActivity > 3600000) { // 1 hour
            rooms.delete(code);
        }
    });
}, 300000); // Every 5 minutes

server.on('connection', (ws) => {
    const clientId = Math.random().toString(36).substring(2);
    clients.set(clientId, { ws, roomCode: null, playerId: clientId });
    
    console.log(`Client connected: ${clientId}`);
    
    ws.on('message', (data) => {
        try {
            const msg = JSON.parse(data);
            const client = clients.get(clientId);
            
            if (msg.type === 'create-room') {
                const code = generateCode();
                const room = new Room(code);
                rooms.set(code, room);
                client.roomCode = code;
                room.addPlayer(clientId, msg.name || 'Player');
                ws.send(JSON.stringify({ 
                    type: 'room-created', 
                    roomCode: code, 
                    playerId: clientId 
                }));
                broadcastRoom(code);
                console.log(`Room created: ${code}`);
            }
            else if (msg.type === 'join-room') {
                const room = rooms.get(msg.roomCode);
                if (!room) {
                    ws.send(JSON.stringify({ 
                        type: 'error', 
                        message: 'Room not found' 
                    }));
                    return;
                }
                client.roomCode = msg.roomCode;
                room.addPlayer(clientId, msg.name || 'Player');
                room.lastActivity = Date.now();
                ws.send(JSON.stringify({ 
                    type: 'room-joined', 
                    roomCode: msg.roomCode, 
                    playerId: clientId 
                }));
                broadcastRoom(msg.roomCode);
                console.log(`Player joined room: ${msg.roomCode}`);
            }
            else if (msg.type === 'start-hand' && client.roomCode) {
                const room = rooms.get(client.roomCode);
                if (room && room.startHand()) {
                    room.lastActivity = Date.now();
                    broadcastRoom(client.roomCode);
                }
            }
            else if (msg.type === 'player-action' && client.roomCode) {
                const room = rooms.get(client.roomCode);
                if (room) {
                    room.handleAction(clientId, msg.action, msg.amount);
                    room.lastActivity = Date.now();
                    broadcastRoom(client.roomCode);
                }
            }
            else if (msg.type === 'leave-room' && client.roomCode) {
                const room = rooms.get(client.roomCode);
                if (room) {
                    room.removePlayer(clientId);
                    broadcastRoom(client.roomCode);
                }
                client.roomCode = null;
            }
        } catch (e) {
            console.error('Message error:', e);
        }
    });
    
    ws.on('close', () => {
        const client = clients.get(clientId);
        if (client?.roomCode) {
            const room = rooms.get(client.roomCode);
            if (room) {
                room.removePlayer(clientId);
                broadcastRoom(client.roomCode);
            }
        }
        clients.delete(clientId);
        console.log(`Client disconnected: ${clientId}`);
    });
    
    ws.on('error', (error) => {
        console.error('WebSocket error:', error);
    });
});

function broadcastRoom(roomCode) {
    const room = rooms.get(roomCode);
    if (!room) return;
    
    clients.forEach((client, cid) => {
        if (client.roomCode === roomCode && client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(JSON.stringify({
                type: 'state-update',
                state: room.getClientState(cid)
            }));
        }
    });
}

console.log(`♠️ Poker WebSocket server running on port ${PORT}`);