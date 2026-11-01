import { Server as HttpServer } from 'http';
import { Server, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import { prisma } from './db';
import { accountAccessError } from '../services/accountAccess';

let io: Server;

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_for_development';
const allowedOrigins = [
  'http://localhost:3000',
  'https://ricos.rwandaiqs.org'
];

export function initializeSocket(server: HttpServer) {
  io = new Server(server, {
    cors: {
      origin: allowedOrigins,
      methods: ['GET', 'POST']
    }
  });

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth.token;
      if (!token) {
        return next(new Error('Authentication error: No token provided'));
      }

      const decoded = jwt.verify(token, JWT_SECRET) as { id: string; role?: string };
      const member = await prisma.member.findUnique({ where: { id: decoded.id }, select: { isLocked: true, renewalDeactivatedAt: true } });
      if (!member || accountAccessError(member)) return next(new Error('Authentication error: Account is unavailable.'));
      (socket as any).user = decoded;
      next();
    } catch (error) {
      next(new Error('Authentication error: Invalid token'));
    }
  });

  io.on('connection', (socket: Socket) => {
    const user = (socket as any).user;
    console.log(`[Socket] User connected: ${user.id} (${user.role || 'Member'})`);

    // Users join a room with their own ID to receive targeted alerts
    socket.join(user.id);
    
    // If Admin/Reviewer/Approver, they can also join an 'admins' room for global ticket updates
    if (user.role && ['Admin', 'Reviewer', 'Approver'].includes(user.role)) {
      socket.join('admins');
    }

    socket.use(async (_packet, next) => {
      try {
        const member = await prisma.member.findUnique({ where: { id: user.id }, select: { isLocked: true, renewalDeactivatedAt: true } });
        if (!member || accountAccessError(member)) { socket.disconnect(true); return; }
        next();
      } catch { next(new Error('Account status could not be checked.')); }
    });

    // Client can explicitly join a ticket room when viewing it
    socket.on('join_ticket', (ticketId: string) => {
      socket.join(`ticket_${ticketId}`);
      console.log(`[Socket] User ${user.id} joined ticket room: ticket_${ticketId}`);
    });

    socket.on('leave_ticket', (ticketId: string) => {
      socket.leave(`ticket_${ticketId}`);
      console.log(`[Socket] User ${user.id} left ticket room: ticket_${ticketId}`);
    });

    socket.on('disconnect', () => {
      console.log(`[Socket] User disconnected: ${user.id}`);
    });
  });

  return io;
}

export function getIO(): Server {
  if (!io) {
    throw new Error('Socket.io has not been initialized');
  }
  return io;
}

// Helper to emit new replies to the specific ticket room and the other party
export function emitTicketReply(ticketId: string, reply: any, receiverUserId: string, isAdminReply: boolean) {
  if (!io) return;
  
  // Emit to anyone actively viewing the ticket thread
  io.to(`ticket_${ticketId}`).emit('new_ticket_reply', { ticketId, reply });

  // If it's an admin replying, also notify the member globally (e.g. for notifications)
  if (isAdminReply) {
    io.to(receiverUserId).emit('ticket_notification', { ticketId, type: 'reply', reply });
  } else {
    // If it's a member replying, notify the admins globally
    io.to('admins').emit('ticket_notification', { ticketId, type: 'reply', reply });
  }
}

export function disconnectMemberSessions(memberId: string) {
  if (io) io.in(memberId).disconnectSockets(true);
}
