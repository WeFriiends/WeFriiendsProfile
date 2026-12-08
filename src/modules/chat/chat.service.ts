import Chat, { IChat } from "./chat.model";
import { firestore, FieldValue } from "../../config/firebase";

type ChatVisibilityAction = 'hide' | 'unhide';

const MESSAGE_USER_FIELDS = ['senderId', 'receiverId'] as const;
type MessageUserField = typeof MESSAGE_USER_FIELDS[number];

export interface BaseOperationResult {
  success: boolean;
  message?: string;
}
export interface HideOperationResult extends BaseOperationResult {
  updatedCount: number;
}
export interface DeleteOperationResult extends BaseOperationResult {
  deletedCount: number;
}
export class ChatService {
  async getAllChats(): Promise<IChat[]> {
    return await Chat.find();
  }

  async createChat(userId: string, friendId: string): Promise<IChat> {
    const chat = {
      participants: [userId, friendId],
    };
    const newChat = new Chat(chat);
    return await newChat.save();
  }

  async getChatByParticipants(
    userId: string,
    friendId: string
  ): Promise<boolean> {
    try {
      const conversationId = [userId, friendId].sort().join("_");
      const doc = await firestore
        .collection("conversations")
        .doc(conversationId)
        .get();
      return doc.exists;
    } catch {
      return false;
    }
  }

  async getChatById(id: string): Promise<IChat | null> {
    return await Chat.findById(id);
  }

  async updateChat(
    id: string,
    updateData: Partial<IChat>
  ): Promise<IChat | null> {
    return await Chat.findByIdAndUpdate(id, updateData, { new: true });
  }

  async deleteChat(id: string): Promise<IChat | null> {
    return await Chat.findByIdAndDelete(id);
  }

  async deleteUserChatsForDeletedUser(userId: string): Promise<DeleteOperationResult> {
    if (!userId) {
      throw new Error('UserId is required');
    }

    try {
      const snapshot = await firestore
        .collection('conversations')
        .where('participants', 'array-contains', userId)
        .select()
        .get();

      const CHAT_BATCH_SIZE = 5;
      const failures: string[] = [];
      let deletedChats = 0;

      for (let i = 0; i < snapshot.docs.length; i += CHAT_BATCH_SIZE) {
        const chunk = snapshot.docs.slice(i, i + CHAT_BATCH_SIZE);
        const results = await Promise.allSettled(
          chunk.map((chatDoc) => firestore.recursiveDelete(chatDoc.ref))
        );

        results.forEach((result, index) => {
          if (result.status === 'fulfilled') {
            deletedChats++;
          } else {
            const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
            failures.push(`${chunk[index].id}: ${reason}`);
          }
        });
      }

      if (failures.length > 0) {
        throw new Error(
          `${failures.length} of ${snapshot.size} conversations were not deleted: ${failures.join('; ')}`
        );
      }

      let deletedMessages = 0;
      for (const field of MESSAGE_USER_FIELDS) {
        deletedMessages += await this.deleteMessagesByUserField(field, userId);
      }

      for (const field of MESSAGE_USER_FIELDS) {
        const leftover = await firestore
          .collectionGroup("messages")
          .where(field, '==', userId)
          .select()
          .limit(1)
          .get();
        if (!leftover.empty) {
          throw new Error(`Messages with ${field}=${userId} still exist after deletion`);
        }
      }

      return {
        success: true,
        deletedCount: deletedChats,
        message: `Deleted ${deletedChats} conversations and ${deletedMessages} messages`,
      };
    } catch (error) {
      throw new Error(
        `Failed to delete chats for user ${userId}: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  private async deleteMessagesByUserField(
    field: MessageUserField,
    userId: string
  ): Promise<number> {
    const PAGE_SIZE = 500;
    const MAX_ATTEMPTS = 3;
    let deleted = 0;

    while (true) {
      const page = await firestore
        .collectionGroup("messages")
        .where(field, '==', userId)
        .select()
        .limit(PAGE_SIZE)
        .get();

      if (page.empty) {
        return deleted;
      }

      const failedPaths: string[] = [];
      const bulkWriter = firestore.bulkWriter();
      bulkWriter.onWriteError((error) => {
        if (error.failedAttempts < MAX_ATTEMPTS) {
          return true;
        }
        failedPaths.push(error.documentRef.path);
        return false;
      });

      for (const doc of page.docs) {
        bulkWriter.delete(doc.ref).catch(() => undefined);
      }
      await bulkWriter.close();

      if (failedPaths.length > 0) {
        throw new Error(
          `Failed to delete ${failedPaths.length} messages by ${field}: ${failedPaths.slice(0, 10).join(', ')}`
        );
      }

      deleted += page.size;
    }
  }

  private async toggleUserChatsVisibility(
    userId: string,
    action: ChatVisibilityAction
  ): Promise<HideOperationResult> {
    if (!userId) {
      throw new Error('UserId is required');
    }

    const isHide = action === 'hide';
    const arrayOperation = isHide ? FieldValue.arrayUnion : FieldValue.arrayRemove;
    const actionText = isHide ? 'hide' : 'unhide';
    const hiddenText = isHide ? 'hidden' : 'visible';

    try {
      const snapshot = await firestore
        .collection('conversations')
        .where('participants', 'array-contains', userId)
        .select('deletedBy')
        .get();

      if (snapshot.empty) {
        return { success: true, updatedCount: 0, message: `No chats found to ${actionText}` };
      }

      const docsToUpdate = snapshot.docs.filter((doc) => {
        const deletedBy = doc.get('deletedBy') as string[] | undefined;
        const isAlreadyDeleted = Boolean(deletedBy?.includes(userId));
        return isHide ? !isAlreadyDeleted : isAlreadyDeleted;
      });

      if (docsToUpdate.length === 0) {
        return { success: true, updatedCount: 0, message: `All chats are already ${hiddenText}`};
      }

      const BATCH_LIMIT = 500;
      const batchPromises: Promise<FirebaseFirestore.WriteResult[]>[] = [];

      for (let i = 0; i < docsToUpdate.length; i += BATCH_LIMIT) {
        const batch = firestore.batch();
        const chunk = docsToUpdate.slice(i, i + BATCH_LIMIT);

        chunk.forEach((doc) => {
          batch.update(doc.ref, {
            deletedBy: arrayOperation(userId),
          });
        });

        batchPromises.push(batch.commit());
      }

      await Promise.all(batchPromises);

      return {
        success: true,
        updatedCount: docsToUpdate.length,
      };
    } catch (error) {
      throw new Error(
        `Failed to ${actionText} chats for user ${userId}: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  async hideUserChatsForDeletedUser(userId: string): Promise<HideOperationResult> {
    return this.toggleUserChatsVisibility(userId, 'hide');
  }

  async unhideUserChatsForDeletedUser(userId: string): Promise<HideOperationResult> {
    return this.toggleUserChatsVisibility(userId, 'unhide');
  }
  

}
