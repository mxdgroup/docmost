// MXD: strip at the bottom of a commentable share page. Guests keep
// commenting exactly as before; this just offers optional sign-in so their
// comments carry their name.
import { useEffect, useRef, useState } from "react";
import { Anchor, Button, Checkbox, Group, Modal, Stack, Text } from "@mantine/core";
import { IconUserCircle } from "@tabler/icons-react";
import { notifications } from "@mantine/notifications";
import { useTranslation } from "react-i18next";
import { useShareIdentity } from "@/features/share/hooks/use-share-identity";
import {
  useSignOutCommenterMutation,
  useVerifyCommenterMutation,
} from "@/features/share/queries/share-commenter-query";
import { getAllGuestCommentTokens } from "@/features/share/guest-identity";
import CommenterSignInModal from "@/features/share/components/commenter-sign-in-modal";

const SIGN_IN_PARAM = "commenterSignIn";

// Extracts a pending sign-in token from the URL on initial mount and strips it
// from the address bar, requiring explicit user confirmation before verifying or
// claiming local guest comment tokens (prevents Login CSRF & comment hijacking).
function usePendingCommenterSignInToken() {
  const [pendingToken, setPendingToken] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    try {
      return new URL(window.location.href).searchParams.get(SIGN_IN_PARAM);
    } catch {
      return null;
    }
  });
  const stripped = useRef(false);

  useEffect(() => {
    if (stripped.current || !pendingToken) return;
    stripped.current = true;
    const url = new URL(window.location.href);
    if (!url.searchParams.has(SIGN_IN_PARAM)) return;
    url.searchParams.delete(SIGN_IN_PARAM);
    window.history.replaceState(
      window.history.state,
      "",
      url.pathname + url.search + url.hash,
    );
  }, [pendingToken]);

  return [pendingToken, setPendingToken] as const;
}

export default function CommenterBanner({
  shareId,
  pageId,
  sharePath,
}: {
  shareId: string;
  pageId: string;
  sharePath: string;
}) {
  const { t } = useTranslation();
  const identity = useShareIdentity();
  const signOut = useSignOutCommenterMutation();
  const verify = useVerifyCommenterMutation();
  const [modalOpen, setModalOpen] = useState(false);
  const [pendingToken, setPendingToken] = usePendingCommenterSignInToken();
  const [claimGuestComments, setClaimGuestComments] = useState(false);

  const confirmSignIn = async () => {
    if (!pendingToken) return;
    const token = pendingToken;
    try {
      const { commenter, claimed } = await verify.mutateAsync({
        token,
        shareId,
        guestComments: claimGuestComments ? getAllGuestCommentTokens() : [],
      });
      setPendingToken(null);
      notifications.show({
        message:
          claimed === 1
            ? t(
                "Signed in as {{name}}. Your earlier comment moved to your account.",
                { name: commenter.name },
              )
            : claimed > 1
              ? t(
                  "Signed in as {{name}}. {{count}} earlier comments moved to your account.",
                  { name: commenter.name, count: claimed },
                )
              : t("Signed in as {{name}}.", { name: commenter.name }),
      });
    } catch {
      setPendingToken(null);
      notifications.show({
        message: t(
          "This sign-in link is invalid or has expired. Request a new one.",
        ),
        color: "red",
      });
    }
  };

  return (
    <>
      <Group
        h="100%"
        px="md"
        justify="center"
        gap="sm"
        wrap="nowrap"
        data-testid="commenter-banner"
      >
        <IconUserCircle size={18} stroke={1.5} style={{ flexShrink: 0 }} />
        {identity.signedIn ? (
          <>
            <Text size="sm" lineClamp={1}>
              {t("Commenting as")} <b>{identity.commenter?.name}</b>
              <Text span size="sm" c="dimmed" visibleFrom="sm">
                {" "}
                ({identity.commenter?.email})
              </Text>
            </Text>
            <Anchor
              component="button"
              size="sm"
              onClick={() => signOut.mutate()}
              style={{ flexShrink: 0 }}
            >
              {t("Sign out")}
            </Anchor>
          </>
        ) : (
          <>
            <Text size="sm" lineClamp={2}>
              {t("You're commenting as a guest.")}{" "}
              <Text span size="sm" c="dimmed" visibleFrom="sm">
                {t("Sign in or create an account to comment under your name (optional).")}
              </Text>
            </Text>
            <Button
              size="compact-sm"
              variant="light"
              onClick={() => setModalOpen(true)}
              style={{ flexShrink: 0 }}
            >
              {t("Sign in")}
            </Button>
          </>
        )}
      </Group>
      <CommenterSignInModal
        opened={modalOpen}
        onClose={() => setModalOpen(false)}
        shareId={shareId}
        pageId={pageId}
        sharePath={sharePath}
        defaultName={identity.guestName}
      />
      <Modal
        opened={!!pendingToken}
        onClose={() => setPendingToken(null)}
        title={t("Confirm commenter sign-in")}
        size="sm"
        centered
      >
        <Stack gap="md">
          <Text size="sm">
            {t(
              "You opened a commenter sign-in link. Confirm below to sign in to this share under your commenter account.",
            )}
          </Text>
          <Checkbox
            size="sm"
            label={t("Move my earlier guest comments on this share to my account")}
            checked={claimGuestComments}
            onChange={(e) => setClaimGuestComments(e.currentTarget.checked)}
          />
          <Group justify="flex-end" gap="sm">
            <Button
              variant="default"
              onClick={() => setPendingToken(null)}
              disabled={verify.isPending}
            >
              {t("Cancel")}
            </Button>
            <Button loading={verify.isPending} onClick={confirmSignIn}>
              {t("Confirm sign-in")}
            </Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
}
