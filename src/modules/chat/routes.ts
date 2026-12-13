import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import {
  addMembersBody, attachmentDetailResponse, attachmentParams, catalogQuery, catalogResponse, codeParams, conversationResponse, createRoomBody, detailResponse, errorResponse, idParams, inviteBody, inviteResponse,
  joinBody, joinResponse, listQuery, listResponse, memberParams, messageResponse, messagesQuery, messagesResponse, muteBody, okResponse, previewResponse, profileResponse, renameBody, reportBody, roomResponse, sendBody, startBody, unreadResponse,
} from './schema.js';
import { chatService as svc } from './service.js';

/** Chat: one-to-one chats with sellers, lodge agents and roommate posters; rooms of up to 10; items attached to messages; reports. Open to buyers, sellers and admins (an admin is a user with extra powers, so they can chat with sellers too). */
export default async function chatRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const uid = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return req.auth.userId;
  };
  const guard = app.requireRole('user', 'seller', 'admin');
  const limit = (max: number, timeWindow = '1 minute') => ({ preValidation: guard, config: { rateLimit: { max, timeWindow } } });
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse };
  const tags = ['chat'];

  r.get('/chat/conversations', { ...limit(120), schema: { tags, summary: 'My chats, newest activity first (keyset pages), the number of chats with unread messages, and whether I can attach items', ...secured, querystring: listQuery, response: { 200: listResponse, ...fail } }, handler: async (req) => svc.list(uid(req), req.query) });
  r.get('/chat/unread-count', { ...limit(240), schema: { tags, summary: 'How many chats have unread messages (for the bell)', ...secured, response: { 200: unreadResponse, ...fail } }, handler: async (req) => svc.unread(uid(req)) });
  r.post('/chat/conversations', { ...limit(30), schema: { tags, summary: 'Open (or find) the chat with whoever owns a seller store, product, lodge or roommate post', ...secured, body: startBody, response: { 200: conversationResponse, ...fail } }, handler: async (req) => svc.start(uid(req), req.body.target) });
  r.get('/chat/conversations/:id', { ...limit(120), schema: { tags, summary: 'One chat with everyone in it (the invite code only for the room admin)', ...secured, params: idParams, response: { 200: detailResponse, ...fail } }, handler: async (req) => svc.detail(uid(req), req.params.id) });
  r.get('/chat/conversations/:id/messages', { ...limit(240), schema: { tags, summary: 'Messages, oldest first. cursor = older page; since = everything after a time (catching up)', ...secured, params: idParams, querystring: messagesQuery, response: { 200: messagesResponse, ...fail } }, handler: async (req) => svc.messages(uid(req), req.params.id, req.query) });
  r.post('/chat/conversations/:id/messages', { ...limit(60), schema: { tags, summary: 'Send a message, optionally with one of my own live items attached. clientId makes a retry safe', ...secured, params: idParams, body: sendBody, response: { 200: messageResponse, ...fail } }, handler: async (req) => svc.send(uid(req), req.params.id, req.body, req.log) });
  r.post('/chat/conversations/:id/read', { ...limit(240), schema: { tags, summary: 'Mark a chat as read', ...secured, params: idParams, response: { 200: okResponse, ...fail } }, handler: async (req) => svc.read(uid(req), req.params.id) });
  r.post('/chat/conversations/:id/mute', { ...limit(60), schema: { tags, summary: 'Mute or unmute push for a chat', ...secured, params: idParams, body: muteBody, response: { 200: okResponse, ...fail } }, handler: async (req) => svc.mute(uid(req), req.params.id, req.body.muted) });
  r.get('/chat/conversations/:id/members/:memberId/profile', { ...limit(120), schema: { tags, summary: 'The side panel: who this is, their store and their 10 newest live items', ...secured, params: memberParams, response: { 200: profileResponse, ...fail } }, handler: async (req) => svc.profile(uid(req), req.params.id, req.params.memberId) });
  r.post('/chat/conversations/:id/report', { ...limit(10, '1 hour'), schema: { tags, summary: 'Report a person (or a whole room) in a chat. The last messages are saved for the admin team', ...secured, params: idParams, body: reportBody, response: { 200: okResponse, ...fail } }, handler: async (req) => svc.report(uid(req), req.params.id, req.body) });

  r.post('/chat/rooms', { ...limit(10, '1 hour'), schema: { tags, summary: 'Make a room from people I already chat with (me plus at most 9)', ...secured, body: createRoomBody, response: { 200: roomResponse, ...fail } }, handler: async (req) => svc.createRoom(uid(req), req.body, req.log) });
  r.get('/chat/rooms/preview/:code', { ...limit(30), schema: { tags, summary: 'What an invite link opens: the room name and how full it is', ...secured, params: codeParams, response: { 200: previewResponse, ...fail } }, handler: async (req) => svc.preview(req.params.code) });
  r.post('/chat/rooms/join', { ...limit(20), schema: { tags, summary: 'Join a room with its invite code (409 ROOM_FULL at 10 people)', ...secured, body: joinBody, response: { 200: joinResponse, ...fail } }, handler: async (req) => svc.join(uid(req), req.body.code) });
  r.post('/chat/conversations/:id/members', { ...limit(20), schema: { tags, summary: 'Room admin: add people I already chat with', ...secured, params: idParams, body: addMembersBody, response: { 200: detailResponse, ...fail } }, handler: async (req) => svc.addMembers(uid(req), req.params.id, req.body.withChatIds, req.log) });
  r.delete('/chat/conversations/:id/members/:memberId', { ...limit(30), schema: { tags, summary: 'Room admin: remove someone (they cannot rejoin with the code)', ...secured, params: memberParams, response: { 200: okResponse, ...fail } }, handler: async (req) => svc.removeMember(uid(req), req.params.id, req.params.memberId) });
  r.post('/chat/conversations/:id/leave', { ...limit(20), schema: { tags, summary: 'Leave a room', ...secured, params: idParams, response: { 200: okResponse, ...fail } }, handler: async (req) => svc.leave(uid(req), req.params.id) });
  r.patch('/chat/conversations/:id', { ...limit(20), schema: { tags, summary: 'Room admin: rename the room', ...secured, params: idParams, body: renameBody, response: { 200: conversationResponse, ...fail } }, handler: async (req) => svc.rename(uid(req), req.params.id, req.body.name) });
  r.post('/chat/conversations/:id/invite', { ...limit(20), schema: { tags, summary: 'Room admin: make a new invite code (the old one stops working) or switch invites off', ...secured, params: idParams, body: inviteBody, response: { 200: inviteResponse, ...fail } }, handler: async (req) => svc.invite(uid(req), req.params.id, req.body.action) });

  r.get('/chat/catalog', { ...limit(60), schema: { tags, summary: 'My live items I can attach (products and lodges of my store, my roommate posts), with how many I have of each kind', ...secured, querystring: catalogQuery, response: { 200: catalogResponse, ...fail } }, handler: async (req) => svc.catalog(uid(req), req.query) });
  r.get('/chat/attachments/:type/:id', { ...limit(120), schema: { tags, summary: 'The full card behind an attached item: photos, facts and whether it can still be had', ...secured, params: attachmentParams, response: { 200: attachmentDetailResponse, ...fail } }, handler: async (req) => svc.attachment(req.params.type, req.params.id) });
}
