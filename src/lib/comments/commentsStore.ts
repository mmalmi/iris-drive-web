/**
 * Comments Store
 * Manages comment threads using Yjs for real-time collaboration
 */
import * as Y from 'yjs';
import type { CommentThread, CommentReply, CommentsState } from './types';
import { generateCommentId } from './types';

export interface CommentsStore {
  /** Get the current state */
  getState(): CommentsState;
  /** Subscribe to state changes */
  subscribe(callback: (state: CommentsState) => void): () => void;
  /** Create a new comment thread */
  createThread(quotedText: string, content: string, authorNpub: string): string;
  /** Add a reply to an existing thread */
  addReply(threadId: string, content: string, authorNpub: string): void;
  /** Resolve a thread */
  resolveThread(threadId: string): void;
  /** Unresolve a thread */
  unresolveThread(threadId: string): void;
  /** Delete a thread */
  deleteThread(threadId: string): void;
  /** Delete a specific comment from a thread */
  deleteComment(threadId: string, commentId: string): void;
  /** Set the active thread */
  setActiveThread(threadId: string | null): void;
  /** Toggle the comments panel */
  togglePanel(): void;
  /** Set panel open state */
  setPanelOpen(open: boolean): void;
  /** Get a thread by ID */
  getThread(threadId: string): CommentThread | undefined;
  /** Get the Yjs map for persistence */
  getYMap(): Y.Map<unknown>;
  /** Destroy the store and clean up subscriptions */
  destroy(): void;
}

/**
 * Create a comments store backed by Yjs for real-time sync
 */
export function createCommentsStore(ydoc: Y.Doc): CommentsStore {
  // Get or create the comments map in the Yjs document
  const ycomments = ydoc.getMap<Y.Map<unknown>>('comments');

  // Local state for UI (not synced via Yjs)
  let activeThreadId: string | null = null;
  let panelOpen = false;

  // Subscribers
  const subscribers = new Set<(state: CommentsState) => void>();

  // Convert Yjs data to CommentThread
  function yMapToThread(ythread: Y.Map<unknown>): CommentThread {
    const comments: CommentReply[] = [];
    const ycommentsList = ythread.get('comments');

    if (ycommentsList instanceof Y.Array) {
      ycommentsList.forEach((ycomment: unknown) => {
        if (!(ycomment instanceof Y.Map)) return;
        const id = ycomment.get('id');
        const content = ycomment.get('content');
        const authorNpub = ycomment.get('authorNpub');
        const createdAt = ycomment.get('createdAt');
        if (typeof id !== 'string' || typeof content !== 'string') return;
        comments.push({
          id,
          content,
          authorNpub: typeof authorNpub === 'string' ? authorNpub : '',
          createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : 0,
        });
      });
    }

    const id = ythread.get('id');
    const quotedText = ythread.get('quotedText');
    const createdAt = ythread.get('createdAt');
    const updatedAt = ythread.get('updatedAt');
    return {
      id: typeof id === 'string' ? id : '',
      quotedText: typeof quotedText === 'string' ? quotedText : '',
      resolved: ythread.get('resolved') === true,
      comments,
      createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : 0,
      updatedAt: typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : 0,
    };
  }

  // Get current state
  function getState(): CommentsState {
    const threads = new Map<string, CommentThread>();

    ycomments.forEach((ythread, threadId) => {
      if (ythread instanceof Y.Map) {
        threads.set(threadId, yMapToThread(ythread));
      }
    });

    return {
      threads,
      activeThreadId,
      panelOpen,
    };
  }

  // Notify subscribers
  function notify() {
    const state = getState();
    subscribers.forEach(cb => cb(state));
  }

  // Subscribe to Yjs changes
  const yObserver = () => notify();
  ycomments.observeDeep(yObserver);

  return {
    getState,

    subscribe(callback) {
      subscribers.add(callback);
      // Immediately call with current state
      callback(getState());
      return () => {
        subscribers.delete(callback);
      };
    },

    createThread(quotedText: string, content: string, authorNpub: string): string {
      const threadId = generateCommentId();
      const now = Date.now();

      // Set active/open before the single transaction so observeDeep delivers
      // the complete state in one notification with one Yjs update.
      activeThreadId = threadId;
      panelOpen = true;
      ydoc.transact(() => {
        const ythread = new Y.Map<unknown>();
        ythread.set('id', threadId);
        ythread.set('quotedText', quotedText);
        ythread.set('resolved', false);
        ythread.set('createdAt', now);
        ythread.set('updatedAt', now);

        const ycommentsList = new Y.Array<Y.Map<unknown>>();
        const firstComment = new Y.Map<unknown>();
        firstComment.set('id', generateCommentId());
        firstComment.set('content', content);
        firstComment.set('authorNpub', authorNpub);
        firstComment.set('createdAt', now);
        ycommentsList.push([firstComment]);

        ythread.set('comments', ycommentsList);
        ycomments.set(threadId, ythread);
      });

      return threadId;
    },

    addReply(threadId: string, content: string, authorNpub: string) {
      const ythread = ycomments.get(threadId);
      if (!ythread || !(ythread instanceof Y.Map)) return;

      const ycommentsList = ythread.get('comments') as Y.Array<Y.Map<unknown>> | undefined;
      if (!ycommentsList) return;

      const now = Date.now();
      ydoc.transact(() => {
        const reply = new Y.Map<unknown>();
        reply.set('id', generateCommentId());
        reply.set('content', content);
        reply.set('authorNpub', authorNpub);
        reply.set('createdAt', now);

        ycommentsList.push([reply]);
        ythread.set('updatedAt', now);
      });
    },

    resolveThread(threadId: string) {
      const ythread = ycomments.get(threadId);
      if (!ythread || !(ythread instanceof Y.Map)) return;

      ydoc.transact(() => {
        ythread.set('resolved', true);
        ythread.set('updatedAt', Date.now());
      });
    },

    unresolveThread(threadId: string) {
      const ythread = ycomments.get(threadId);
      if (!ythread || !(ythread instanceof Y.Map)) return;

      ydoc.transact(() => {
        ythread.set('resolved', false);
        ythread.set('updatedAt', Date.now());
      });
    },

    deleteThread(threadId: string) {
      const existed = ycomments.has(threadId);
      const clearedActive = activeThreadId === threadId;
      if (clearedActive) activeThreadId = null;
      if (existed) {
        ydoc.transact(() => {
          ycomments.delete(threadId);
        });
      } else if (clearedActive) {
        notify();
      }
    },

    deleteComment(threadId: string, commentId: string) {
      const ythread = ycomments.get(threadId);
      if (!ythread || !(ythread instanceof Y.Map)) return;

      const ycommentsList = ythread.get('comments') as Y.Array<Y.Map<unknown>> | undefined;
      if (!ycommentsList) return;

      // Find and remove the comment
      let indexToRemove = -1;
      ycommentsList.forEach((ycomment: Y.Map<unknown>, index: number) => {
        if (ycomment.get('id') === commentId) {
          indexToRemove = index;
        }
      });

      if (indexToRemove !== -1) {
        // If it's the only comment, delete the whole thread
        if (ycommentsList.length === 1) {
          if (activeThreadId === threadId) activeThreadId = null;
          ydoc.transact(() => {
            ycomments.delete(threadId);
          });
        } else {
          ydoc.transact(() => {
            ycommentsList.delete(indexToRemove, 1);
            ythread.set('updatedAt', Date.now());
          });
        }
      }
    },

    setActiveThread(threadId: string | null) {
      activeThreadId = threadId;
      notify();
    },

    togglePanel() {
      panelOpen = !panelOpen;
      notify();
    },

    setPanelOpen(open: boolean) {
      panelOpen = open;
      notify();
    },

    getThread(threadId: string): CommentThread | undefined {
      const ythread = ycomments.get(threadId);
      if (!ythread || !(ythread instanceof Y.Map)) return undefined;
      return yMapToThread(ythread);
    },

    getYMap(): Y.Map<unknown> {
      return ycomments as Y.Map<unknown>;
    },

    destroy() {
      ycomments.unobserveDeep(yObserver);
      subscribers.clear();
    },
  };
}
