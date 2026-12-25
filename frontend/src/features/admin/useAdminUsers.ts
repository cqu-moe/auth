import { useCallback, useEffect, useRef, useState } from "react";
import { adminErrorMessage, adminFetch } from "../../lib/api/admin";

export interface User {
  id: string;
  name: string;
  email: string;
  role: string;
  banned: boolean;
  createdAt: string;
}

interface UserPage {
  data: User[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

type Change = Pick<User, "banned"> | Pick<User, "role">;
type RowState =
  | { pending: Change; error?: never }
  | { pending?: never; error: string; name: string; change: Change };

export function useAdminUsers() {
  const [list, setList] = useState<UserPage | null>(null);
  const [selectedUser, setSelectedUser] = useState<User | null>(null);
  const [navigating, setNavigating] = useState(false);
  const [listError, setListError] = useState("");
  const [actions, setActions] = useState<Partial<Record<string, RowState>>>({});
  const displayedPage = useRef(1);
  const reading = useRef<{ page: number; controller: AbortController } | null>(null);

  const fetchUsers = useCallback(async (page: number) => {
    reading.current?.controller.abort();
    const controller = new AbortController();
    const { signal } = controller;
    reading.current = { page, controller };
    setNavigating(page !== displayedPage.current);
    setListError("");
    try {
      const res = await adminFetch(`/admin/users?page=${page}&limit=20`, { signal });
      const result: UserPage | null = res.ok ? await res.json() : null;
      if (signal.aborted) return;
      if (!result) {
        setListError("加载用户列表失败");
        return;
      }
      displayedPage.current = page;
      setList(result);
      // Pagination can move the selected user off this page while their editor is open.
      setSelectedUser(selected => selected && (result.data.find(user => user.id === selected.id) ?? selected));
    } catch {
      if (!signal.aborted) setListError("网络错误，请稍后重试");
    } finally {
      if (!signal.aborted) {
        reading.current = null;
        setNavigating(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchUsers(1);
    return () => reading.current?.controller.abort();
  }, [fetchUsers]);

  const dismissFailure = (id: string) => {
    setActions(current => {
      if (!current[id]?.error) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  const updateUser = async (user: User, change: Change) => {
    const { id } = user;
    if (actions[id]?.pending) return;
    setActions(current => ({ ...current, [id]: { pending: change } }));
    let error = "";
    try {
      const res = await adminFetch(`/admin/users/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
      });
      if (!res.ok) {
        const fallback = "操作失败，请稍后重试";
        error = res.status === 409 ? await adminErrorMessage(res, fallback) : fallback;
        return;
      }
      // PATCH confirms the requested fields. A slow list read must not keep
      // this row locked, and a failed navigation must not change its page.
      setList(current => current && ({
        ...current,
        data: current.data.map(user => user.id === id ? { ...user, ...change } : user),
      }));
      void fetchUsers(reading.current?.page ?? displayedPage.current);
    } catch {
      error = "网络错误，请稍后重试";
    } finally {
      setActions(current => {
        const next = { ...current };
        if (error) next[id] = { error, change, name: user.name || user.email };
        else delete next[id];
        return next;
      });
    }
  };

  return { list, listError, navigating, actions, fetchUsers, updateUser, selectedUser, setSelectedUser, dismissFailure };
}
