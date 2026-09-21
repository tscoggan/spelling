import { Button } from "@/components/ui/button";
import { isNativePlatform } from "@/lib/platform";
import { nativeSpeak, nativeStop } from "@/lib/native-speech";
import { Card } from "@/components/ui/card";
import { LogOut, Bell, Settings, Volume2, HelpCircle, Mail, BookOpen, Trophy, Gamepad2, List, Send, UserCircle, Palette, Lock, ShoppingCart, Info, CreditCard, Calendar, DollarSign, RefreshCw, FileText } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { useGuestSession } from "@/hooks/use-guest-session";
import { useTheme } from "@/hooks/use-theme";
import { useQuery } from "@tanstack/react-query";
import { useState, useEffect, useRef } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Check, X, UserPlus, Users, Flag, Edit } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { appConfig } from "@/lib/config";
import { useLocation } from "wouter";
import { assetUrl } from "@/lib/apiBase";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { APP_VERSION } from "@shared/version";
import { FeatureComparisonDialog } from "@/components/feature-comparison-dialog";
import { useNativeIAP, IAP_PRODUCTS } from "@/hooks/use-native-iap";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

function formatPaymentMethod(method: string | null): string {
  if (method === "apple_iap") return "Apple App Store";
  if (method === "google_play") return "Google Play";
  return method || "Not set";
}

export function UserHeader() {
  const { user, logoutMutation, isGuestMode } = useAuth();
  useGuestSession(); // Ensure guest session context is available
  const { currentTheme, themeAssets, setTheme, unlockedThemes, allThemes, isLoading: isThemeLoading } = useTheme();
  const [, setLocation] = useLocation();
  const iap = useNativeIAP();
  const onNative = isNativePlatform();
  const [todoModalOpen, setTodoModalOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [featureComparisonOpen, setFeatureComparisonOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [myAccountOpen, setMyAccountOpen] = useState(false);
  const [renewPlanType, setRenewPlanType] = useState<"monthly" | "yearly">("yearly");
  const [renewPromoCode, setRenewPromoCode] = useState("");
  const [renewPromoValidating, setRenewPromoValidating] = useState(false);
  const [renewPromoValid, setRenewPromoValid] = useState<{ discountPercent: number; code: string; applicablePlans: string; duration: string } | null>(null);
  const [renewPromoError, setRenewPromoError] = useState<string | null>(null);
  const [contactName, setContactName] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [contactMessage, setContactMessage] = useState("");
  const [sendingMessage, setSendingMessage] = useState(false);
  
  // Profile form state
  const [profileFirstName, setProfileFirstName] = useState("");
  const [profileLastName, setProfileLastName] = useState("");
  const [profileEmail, setProfileEmail] = useState("");
  const [profileAvatar, setProfileAvatar] = useState("");
  const [profileAvatarFile, setProfileAvatarFile] = useState<File | null>(null);
  const [profileAvatarPreview, setProfileAvatarPreview] = useState<string | null>(null);
  const [availableVoices, setAvailableVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [showWordHints, setShowWordHints] = useState(() => {
    const saved = localStorage.getItem('showWordHints');
    return saved !== null ? saved === 'true' : true;
  });
  
  // Ref to track if we need to persist a default voice to database (single-shot)
  const pendingDefaultVoiceRef = useRef<string | null>(null);
  const hasPersistedDefaultRef = useRef(false);
  // State to trigger retry on error (increments to re-trigger persistence useEffect)
  const [retryTrigger, setRetryTrigger] = useState(0);
  // Ref to track retry attempts and prevent infinite loops
  const retryAttemptsRef = useRef(0);
  const MAX_RETRY_ATTEMPTS = 3;
  // Ref to track the intended (most recent) voice selection
  const intendedVoiceRef = useRef<string | null>(null);
  
  // Initialize selectedVoice from saved preference immediately (synchronous)
  const [selectedVoice, setSelectedVoice] = useState<string | null>(() => {
    // Try to get saved preference from localStorage first
    const localStoragePreference = localStorage.getItem('preferredVoice');
    return localStoragePreference || null;
  });
  
  const { toast } = useToast();

  // Opens the iOS App Store subscription-management screen (Apple manages
  // renewals/cancellation for IAP subscriptions).
  const openAppStoreSubscriptions = () => {
    const url = 'itms-apps://apps.apple.com/account/subscriptions';
    try {
      const w = window.open(url, '_system');
      if (!w) window.location.href = url;
    } catch {
      window.location.href = url;
    }
  };

  const handleIapPurchase = async () => {
    const productId = renewPlanType === "monthly" ? IAP_PRODUCTS.MONTHLY : IAP_PRODUCTS.ANNUAL;
    try {
      await iap.purchase(productId);
      queryClient.invalidateQueries({ queryKey: ["/api/family/account", user?.id] });
      toast({ title: "Subscription active", description: "Thank you! Your subscription is now active." });
    } catch (err: any) {
      if (err?.message !== 'Purchase cancelled') {
        toast({ title: "Purchase failed", description: err?.message, variant: "destructive" });
      }
    }
  };

  const handleIapRestore = async () => {
    const ok = await iap.restore();
    if (ok) {
      queryClient.invalidateQueries({ queryKey: ["/api/family/account", user?.id] });
      toast({ title: "Purchases restored", description: "Any active subscription has been restored." });
    } else {
      toast({ title: "Nothing to restore", description: "No active subscription found for this Apple ID." });
    }
  };

  const deleteAccountMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("DELETE", "/api/account");
      return res.json();
    },
    onSuccess: () => {
      queryClient.clear();
      setLocation("/auth");
    },
    onError: (error: any) => {
      toast({ title: "Failed to delete account", description: error.message, variant: "destructive" });
    },
  });

  const { data: todoCount = 0 } = useQuery<number>({
    queryKey: ["/api/user-to-dos/count", user?.id],
    queryFn: async () => {
      const res = await fetch("/api/user-to-dos/count", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch todo count");
      return await res.json();
    },
    enabled: !isGuestMode && !!user,
    refetchInterval: 30000, // Poll every 30 seconds for new notifications
    refetchOnWindowFocus: true, // Also check when user returns to tab
  });

  const { data: todos = [] } = useQuery<any[]>({
    queryKey: ["/api/user-to-dos", user?.id],
    queryFn: async () => {
      const res = await fetch("/api/user-to-dos", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch todos");
      return await res.json();
    },
    enabled: !isGuestMode && !!user && todoModalOpen,
  });

  const { data: appVersion } = useQuery<{ version: string }>({
    queryKey: ["/api/app-version"],
    queryFn: async () => {
      const res = await fetch("/api/app-version");
      if (!res.ok) return { version: APP_VERSION };
      return await res.json();
    },
    staleTime: 60000,
  });

  interface AccountInfo {
    accountType: string;
    createdAt: string;
    subscriptionExpiresAt: string | null;
    lastPaymentMethod: string | null;
    subscriptionAmount: number | null;
    vpcStatus?: string;
    autoRenew: boolean;
    stripeSubscriptionId: string | null;
    appliedPromoCode: string | null;
    promoDiscountPercent: number;
    isParent: boolean;
    paymentHistory: {
      id: number;
      amount: number;
      paymentMethod: string;
      paymentDate: string;
      description: string | null;
      status: string;
    }[];
  }

  const { data: accountInfo, isLoading: isLoadingAccount } = useQuery<AccountInfo>({
    queryKey: ["/api/family/account", user?.id],
    queryFn: async () => {
      const res = await fetch("/api/family/account", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch account info");
      return await res.json();
    },
    enabled: !isGuestMode && !!user && myAccountOpen,
  });

  const validateRenewPromo = async () => {
    const code = renewPromoCode.trim();
    if (!code) return;
    setRenewPromoValidating(true);
    setRenewPromoError(null);
    setRenewPromoValid(null);
    try {
      const res = await apiRequest("POST", "/api/promo-codes/validate", { code });
      const data = await res.json();
      if (!res.ok) {
        setRenewPromoError(data.error || "Invalid promo code");
      } else {
        setRenewPromoValid({ discountPercent: data.discountPercent, code: data.code, applicablePlans: data.applicablePlans, duration: data.duration });
      }
    } catch {
      setRenewPromoError("Failed to validate code. Please try again.");
    } finally {
      setRenewPromoValidating(false);
    }
  };

  const startSubscriptionMutation = useMutation({
    mutationFn: async (priceInterval: "monthly" | "yearly") => {
      // Normalize to "month"/"year" which is what the checkout endpoint expects
      const normalizedInterval = priceInterval === "monthly" ? "month" : "year";
      // Check if the promo code applies to the selected plan
      const promoApplies = renewPromoValid && (
        renewPromoValid.applicablePlans === "both" ||
        (normalizedInterval === "month" && renewPromoValid.applicablePlans === "monthly") ||
        (normalizedInterval === "year" && renewPromoValid.applicablePlans === "annual")
      );
      const res = await apiRequest("POST", "/api/stripe/create-checkout", {
        type: "family_subscription",
        priceInterval: normalizedInterval,
        intent: "renew",
        ...(promoApplies ? { promoCode: renewPromoValid!.code } : {}),
      });
      return res.json() as Promise<{ url: string }>;
    },
    onSuccess: (data) => {
      window.location.href = data.url;
    },
    onError: (error: Error) => {
      toast({
        title: "Checkout Failed",
        description: error.message || "Unable to start checkout. Please try again.",
        variant: "destructive",
      });
    },
  });

  const autoRenewMutation = useMutation({
    mutationFn: async (autoRenew: boolean) => {
      const res = await apiRequest("POST", "/api/family/auto-renew", { autoRenew });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/family/account", user?.id] });
      toast({ title: "Auto-renewal updated" });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to update auto-renewal", description: error.message, variant: "destructive" });
    },
  });

  // Silently sync subscription status from Stripe whenever the account dialog opens
  // and the stored expiry is in the past — catches renewals that webhook may have missed.
  const syncSubscriptionMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/family/sync-subscription", {});
      return res.json() as Promise<{ synced: boolean; subscriptionExpiresAt?: string }>;
    },
    onSuccess: (data) => {
      if (data.synced) {
        queryClient.invalidateQueries({ queryKey: ["/api/family/account", user?.id] });
      }
    },
  });

  useEffect(() => {
    if (!accountInfo) return;
    if (accountInfo.accountType !== "family_parent") return;
    if (!accountInfo.stripeSubscriptionId) return;
    const isExpiredOrExpiring = !accountInfo.subscriptionExpiresAt ||
      new Date(accountInfo.subscriptionExpiresAt) < new Date();
    if (isExpiredOrExpiring) {
      syncSubscriptionMutation.mutate();
    }
  }, [accountInfo?.subscriptionExpiresAt, accountInfo?.stripeSubscriptionId]);

  const completeTodoMutation = useMutation({
    mutationFn: async (todoId: number) => {
      await apiRequest("POST", `/api/user-to-dos/${todoId}/complete`, {});
    },
    onMutate: async (todoId: number) => {
      if (!user?.id) return;
      
      await queryClient.cancelQueries({ queryKey: ["/api/user-to-dos", user.id] });
      await queryClient.cancelQueries({ queryKey: ["/api/user-to-dos/count", user.id] });

      const previousTodos = queryClient.getQueryData<any[]>(["/api/user-to-dos", user.id]);
      const previousCount = queryClient.getQueryData<number>(["/api/user-to-dos/count", user.id]);

      queryClient.setQueryData<any[]>(["/api/user-to-dos", user.id], (old) => 
        old ? old.filter(todo => todo.id !== todoId) : []
      );
      queryClient.setQueryData<number>(["/api/user-to-dos/count", user.id], (old) => 
        Math.max(0, (old || 1) - 1)
      );

      return { previousTodos, previousCount, userId: user.id };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/user-to-dos"] });
      queryClient.invalidateQueries({ queryKey: ["/api/user-to-dos/count"] });
      toast({
        title: "Success!",
        description: "To-do completed",
      });
    },
    onError: (error: any, _todoId, context) => {
      if (context?.userId) {
        if (context.previousTodos) {
          queryClient.setQueryData(["/api/user-to-dos", context.userId], context.previousTodos);
        }
        if (context.previousCount !== undefined) {
          queryClient.setQueryData(["/api/user-to-dos/count", context.userId], context.previousCount);
        }
      }
      toast({
        title: "Error",
        description: error.message || "Failed to complete to-do",
        variant: "destructive",
      });
    },
  });

  const acceptInviteMutation = useMutation({
    mutationFn: async ({ groupId, todoId }: { groupId: number; todoId: number }) => {
      const response = await apiRequest("POST", `/api/user-groups/${groupId}/accept-invite`, {});
      return { data: await response.json(), todoId };
    },
    onSuccess: async (result) => {
      // Complete the todo only after successful acceptance
      await apiRequest("POST", `/api/user-to-dos/${result.todoId}/complete`, {});
      queryClient.invalidateQueries({ queryKey: ["/api/user-groups", user?.id] });
      if (result.data?.groupId) {
        queryClient.invalidateQueries({ queryKey: ["/api/user-groups", result.data.groupId, "members"] });
      }
      queryClient.invalidateQueries({ queryKey: ["/api/user-to-dos"] });
      queryClient.invalidateQueries({ queryKey: ["/api/user-to-dos/count"] });
      // Invalidate shared word lists since joining a group may grant access to new lists
      queryClient.invalidateQueries({ queryKey: ["/api/word-lists/shared-with-me"] });
      toast({
        title: "Success!",
        description: "You have joined the group",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to accept invite",
        variant: "destructive",
      });
    },
  });

  const approveAccessRequestMutation = useMutation({
    mutationFn: async ({ groupId, userId, todoId }: { groupId: number; userId: number; todoId: number }) => {
      const response = await apiRequest("POST", `/api/user-groups/${groupId}/approve-request`, { userId });
      return { data: await response.json(), todoId };
    },
    onSuccess: async (result) => {
      // Complete the todo only after successful approval
      await apiRequest("POST", `/api/user-to-dos/${result.todoId}/complete`, {});
      queryClient.invalidateQueries({ queryKey: ["/api/user-groups", user?.id] });
      if (result.data?.groupId) {
        queryClient.invalidateQueries({ queryKey: ["/api/user-groups", result.data.groupId, "members"] });
      }
      queryClient.invalidateQueries({ queryKey: ["/api/user-to-dos"] });
      queryClient.invalidateQueries({ queryKey: ["/api/user-to-dos/count"] });
      // Invalidate shared word lists for the current user (approver)
      // Note: The newly approved member's cache won't update until they navigate or refresh
      queryClient.invalidateQueries({ queryKey: ["/api/word-lists/shared-with-me"] });
      toast({
        title: "Success!",
        description: "User has been added to the group",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to approve request",
        variant: "destructive",
      });
    },
  });

  // Avatar options for profile edit
  const avatarOptions = [
    { emoji: "🐶", label: "Dog" },
    { emoji: "🐱", label: "Cat" },
    { emoji: "🐻", label: "Bear" },
    { emoji: "🦊", label: "Fox" },
    { emoji: "🐼", label: "Panda" },
    { emoji: "🦁", label: "Lion" },
    { emoji: "🐯", label: "Tiger" },
    { emoji: "🐸", label: "Frog" },
    { emoji: "🐵", label: "Monkey" },
    { emoji: "🦉", label: "Owl" },
    { emoji: "🦄", label: "Unicorn" },
    { emoji: "🐲", label: "Dragon" },
  ];

  // Profile update mutation
  const updateProfileMutation = useMutation({
    mutationFn: async (data: { firstName?: string; lastName?: string; email?: string; selectedAvatar?: string }) => {
      const response = await apiRequest("PATCH", "/api/user/profile", data);
      return await response.json();
    },
    onSuccess: () => {
      // Invalidate user query to refresh auth context with updated profile
      queryClient.invalidateQueries({ queryKey: ["/api/user"] });
      setProfileOpen(false);
      toast({
        title: "Success!",
        description: "Profile updated successfully",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update profile",
        variant: "destructive",
      });
    },
  });

  // Populate profile form when dialog opens
  useEffect(() => {
    if (profileOpen && user) {
      setProfileFirstName(user.firstName || "");
      setProfileLastName(user.lastName || "");
      setProfileEmail(user.email || "");
      setProfileAvatar(user.selectedAvatar || avatarOptions[0].emoji);
      setProfileAvatarFile(null);
      setProfileAvatarPreview(null);
    }
  }, [profileOpen, user]);

  const handleProfileAvatarFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (file.size > 5 * 1024 * 1024) {
        toast({
          title: "File Too Large",
          description: "Avatar image must be less than 5MB",
          variant: "destructive",
        });
        return;
      }
      
      setProfileAvatarFile(file);
      
      const reader = new FileReader();
      reader.onloadend = () => {
        setProfileAvatarPreview(reader.result as string);
        setProfileAvatar("custom");
      };
      reader.readAsDataURL(file);
    }
  };

  const handleSaveProfile = async () => {
    let avatarUrl = profileAvatar;
    
    // Upload custom avatar if selected
    if (profileAvatarFile && profileAvatar === "custom") {
      try {
        const formData = new FormData();
        formData.append('avatar', profileAvatarFile);
        
        const uploadRes = await fetch('/api/upload-avatar', {
          method: 'POST',
          body: formData,
        });
        
        if (!uploadRes.ok) {
          throw new Error('Failed to upload avatar');
        }
        
        const uploadData = await uploadRes.json();
        avatarUrl = uploadData.avatarUrl;
      } catch (error) {
        toast({
          title: "Avatar Upload Failed",
          description: "Failed to upload custom avatar. Keeping current avatar.",
          variant: "destructive",
        });
        avatarUrl = user?.selectedAvatar || avatarOptions[0].emoji;
      }
    }
    
    if (user?.accountType === 'family_child') {
      updateProfileMutation.mutate({ selectedAvatar: avatarUrl });
    } else {
      updateProfileMutation.mutate({
        firstName: profileFirstName,
        lastName: profileLastName,
        email: profileEmail,
        selectedAvatar: avatarUrl,
      });
    }
  };

  const handleLogout = () => {
    logoutMutation.mutate();
  };

  const handleAcceptInvite = (todo: any) => {
    acceptInviteMutation.mutate({ groupId: todo.groupId, todoId: todo.id });
  };

  const handleApproveRequest = (todo: any) => {
    approveAccessRequestMutation.mutate({ groupId: todo.groupId, userId: todo.requesterId, todoId: todo.id });
  };

  const handleDecline = (todoId: number) => {
    completeTodoMutation.mutate(todoId);
  };

  // Load available voices
  useEffect(() => {
    if (!('speechSynthesis' in window)) {
      setAvailableVoices([]);
      return;
    }

    const loadVoices = () => {
      try {
        const voices = window.speechSynthesis.getVoices();
        
        // Don't process until we have voices (Chrome loads async)
        if (voices.length === 0) {
          return;
        }
        
        const englishVoices = voices.filter(voice => voice.lang.startsWith('en'));
        setAvailableVoices(englishVoices);

        // Load voice preference from user profile
        const userPreference = user?.preferredVoice;
        const localStoragePreference = localStorage.getItem('preferredVoice');
        const savedVoice = userPreference || localStoragePreference;

        // If saved voice is valid, use it
        if (savedVoice && englishVoices.find(v => v.name === savedVoice)) {
          setSelectedVoice(savedVoice);
          return;
        }

        // Only set default if there's no saved preference at all and we haven't persisted one yet
        if (!savedVoice && englishVoices.length > 0 && !hasPersistedDefaultRef.current) {
          // Default to female US English voice
          const femaleVoiceNames = [
            'google us english female',
            'google uk english female',
            'microsoft zira',
            'samantha',
            'karen',
            'serena',
            'fiona',
            'tessa',
            'victoria',
            'susan',
            'female'
          ];

          let defaultVoice = null;
          
          // Try to find US English female voice first
          for (const voiceName of femaleVoiceNames) {
            defaultVoice = englishVoices.find(voice =>
              voice.name.toLowerCase().includes(voiceName) &&
              voice.lang.startsWith('en-US')
            );
            if (defaultVoice) break;
          }

          // Fallback to any female English voice
          if (!defaultVoice) {
            for (const voiceName of femaleVoiceNames) {
              defaultVoice = englishVoices.find(voice =>
                voice.name.toLowerCase().includes(voiceName)
              );
              if (defaultVoice) break;
            }
          }

          // Final fallback to first available voice
          if (!defaultVoice) {
            defaultVoice = englishVoices[0];
          }

          // Set and persist the default voice so other parts of the app can use it
          if (defaultVoice) {
            setSelectedVoice(defaultVoice.name);
            // Persist to localStorage so game and other components can access it
            localStorage.setItem('preferredVoice', defaultVoice.name);
            // Store in ref to trigger database persistence (single-shot)
            pendingDefaultVoiceRef.current = defaultVoice.name;
          }
        }
      } catch (error) {
        console.error('Error loading voices:', error);
        setAvailableVoices([]);
      }
    };

    loadVoices();

    const handleVoicesChanged = () => {
      loadVoices();
    };

    if (window.speechSynthesis.onvoiceschanged !== undefined) {
      window.speechSynthesis.onvoiceschanged = handleVoicesChanged;
    }

    return () => {
      // Cleanup: remove the handler
      if (window.speechSynthesis.onvoiceschanged !== undefined) {
        window.speechSynthesis.onvoiceschanged = null;
      }
    };
  }, [user]);

  // Sync voice preference from user profile when it loads
  useEffect(() => {
    if (user?.preferredVoice && user.preferredVoice !== selectedVoice) {
      setSelectedVoice(user.preferredVoice);
      localStorage.setItem('preferredVoice', user.preferredVoice);
    }
  }, [user?.preferredVoice]);

  // Mutation to update voice preference
  const updateVoicePreferenceMutation = useMutation({
    mutationFn: async (voiceName: string) => {
      return await apiRequest("PATCH", "/api/user", { preferredVoice: voiceName });
    },
    onSuccess: (_data, voiceName) => {
      // Check if this mutation result is stale (user has since selected a different voice)
      if (intendedVoiceRef.current && intendedVoiceRef.current !== voiceName) {
        // User selected a different voice while this mutation was in-flight
        // Re-send the correct (intended) voice to fix the race condition
        updateVoicePreferenceMutation.mutate(intendedVoiceRef.current);
        return; // Don't invalidate or show toast for stale update
      }
      
      queryClient.invalidateQueries({ queryKey: ['/api/user'] });
      
      // Only mark as persisted if this was an auto-default (not manual change)
      if (pendingDefaultVoiceRef.current === voiceName) {
        hasPersistedDefaultRef.current = true;
        pendingDefaultVoiceRef.current = null;
      }
      
      toast({
        title: "Success!",
        description: "Voice preference saved",
      });
    },
    onError: (error, voiceName) => {
      console.error("Failed to save voice preference:", error);
      
      // If this was an auto-default that failed, allow retry (up to MAX_RETRY_ATTEMPTS)
      if (pendingDefaultVoiceRef.current === voiceName) {
        retryAttemptsRef.current += 1;
        
        if (retryAttemptsRef.current < MAX_RETRY_ATTEMPTS) {
          hasPersistedDefaultRef.current = false;
          // Increment retry trigger to re-run persistence useEffect
          setRetryTrigger(prev => prev + 1);
        } else {
          // Max retries reached, give up
          console.warn(`Max retry attempts (${MAX_RETRY_ATTEMPTS}) reached for voice preference persistence`);
          pendingDefaultVoiceRef.current = null;
          hasPersistedDefaultRef.current = true; // Prevent further attempts
        }
      }
      
      toast({
        title: "Error",
        description: "Failed to save voice preference",
        variant: "destructive",
      });
    }
  });

  // Save voice preference
  const handleVoiceChange = (voiceName: string) => {
    setSelectedVoice(voiceName);
    localStorage.setItem('preferredVoice', voiceName);
    
    // Track this as the intended voice (most recent selection)
    intendedVoiceRef.current = voiceName;
    
    // Clear pending default voice to prevent it from overriding manual selection
    if (pendingDefaultVoiceRef.current) {
      pendingDefaultVoiceRef.current = null;
      hasPersistedDefaultRef.current = true; // Mark as handled
    }
    
    if (user) {
      updateVoicePreferenceMutation.mutate(voiceName);
    }
  };

  // Reset refs when user changes (logout/login)
  useEffect(() => {
    pendingDefaultVoiceRef.current = null;
    hasPersistedDefaultRef.current = false;
    retryAttemptsRef.current = 0;
    intendedVoiceRef.current = null;
  }, [user?.id]);

  // Persist default voice to database (with retry on error)
  useEffect(() => {
    // Only persist if we have a pending default voice and haven't already persisted
    if (pendingDefaultVoiceRef.current && !hasPersistedDefaultRef.current && user && !user.preferredVoice) {
      const voiceToPersist = pendingDefaultVoiceRef.current;
      // Track this as the intended voice (for race condition detection)
      intendedVoiceRef.current = voiceToPersist;
      // Don't set hasPersistedDefaultRef here - let the mutation callbacks handle it
      // This allows retry on error (triggered by retryTrigger state change)
      updateVoicePreferenceMutation.mutate(voiceToPersist);
    }
  }, [pendingDefaultVoiceRef.current, user, retryTrigger]);

  // Save showWordHints preference to localStorage
  useEffect(() => {
    localStorage.setItem('showWordHints', String(showWordHints));
  }, [showWordHints]);

  // Text-to-speech function
  const speakWord = (text: string) => {
    // On native platforms use the device TTS engine instead of Web Speech API.
    if (isNativePlatform()) {
      nativeStop().catch(() => {}).finally(() => nativeSpeak(text));
      return;
    }

    if (!selectedVoice) return;
    
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    const voice = availableVoices.find((v) => v.name === selectedVoice);
    if (voice) {
      utterance.voice = voice;
    }
    window.speechSynthesis.speak(utterance);
  };

  return (
    <>
      <div className="flex justify-end mb-6">
        <Card className="px-4 py-2">
          <div className="flex items-center gap-3">
            {user?.accountType === 'free' ? (
              <div 
                className="flex items-center gap-2 rounded-md px-2 py-1"
                data-testid="text-guest-username"
              >
                <div className="text-gray-800 dark:text-gray-200" data-testid="text-username">
                  guest
                </div>
              </div>
            ) : (
              <button 
                className="flex items-center gap-2 hover-elevate active-elevate-2 rounded-md px-2 py-1 cursor-pointer"
                onClick={() => setProfileOpen(true)}
                data-testid="button-edit-profile"
              >
                {user?.selectedAvatar && (
                  user.selectedAvatar.startsWith('/objects/') ? (
                    <img 
                      src={assetUrl(user.selectedAvatar)} 
                      alt="User avatar" 
                      className="w-8 h-8 rounded-full object-cover"
                      data-testid="img-user-avatar"
                    />
                  ) : (
                    <div className="text-2xl" data-testid="text-user-avatar">{user.selectedAvatar}</div>
                  )
                )}
                <div className="text-gray-800 dark:text-gray-200" data-testid="text-username">
                  {user?.username}
                </div>
              </button>
            )}
            <div className="flex items-center gap-2">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon"
                    onClick={() => setTodoModalOpen(true)}
                    className="relative"
                    data-testid="button-todos"
                  >
                    <Bell className="w-4 h-4" />
                    {todoCount > 0 && (
                      <span className="absolute -top-1 -right-1 bg-red-600 text-white text-xs rounded-full w-5 h-5 flex items-center justify-center font-semibold" data-testid="badge-todo-count">
                        {todoCount}
                      </span>
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  <p>Notifications</p>
                </TooltipContent>
              </Tooltip>
              {user?.role !== "teacher" && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="outline"
                      size="icon"
                      onClick={() => setSettingsOpen(true)}
                      data-testid="button-settings"
                    >
                      <Settings className="w-4 h-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>Settings</p>
                  </TooltipContent>
                </Tooltip>
              )}
              {!isGuestMode && (user?.accountType === 'family_parent' || user?.accountType === 'family_child' || user?.accountType === 'school') && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="outline"
                      size="icon"
                      onClick={() => setMyAccountOpen(true)}
                      data-testid="button-my-account"
                    >
                      <CreditCard className="w-4 h-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>My Account</p>
                  </TooltipContent>
                </Tooltip>
              )}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon"
                    onClick={() => setHelpOpen(true)}
                    data-testid="button-help"
                  >
                    <HelpCircle className="w-4 h-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  <p>Help</p>
                </TooltipContent>
              </Tooltip>
              <Button
                variant="outline"
                size="sm"
                onClick={handleLogout}
                disabled={logoutMutation.isPending}
                data-testid="button-logout"
              >
                <LogOut className="w-4 h-4 mr-2" />
                {logoutMutation.isPending ? "Logging out..." : "Logout"}
              </Button>
            </div>
          </div>
        </Card>
      </div>

      <Dialog open={todoModalOpen} onOpenChange={setTodoModalOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Notifications</DialogTitle>
            <DialogDescription>
              You have {todoCount} pending notification{todoCount !== 1 ? 's' : ''}
            </DialogDescription>
          </DialogHeader>
          <ScrollArea className="max-h-[400px] pr-4">
            <div className="space-y-3">
              {todos.length === 0 ? (
                <p className="text-gray-600 text-center py-8">No pending notifications</p>
              ) : (
                todos.map((todo: any) => {
                  const metadata = todo.metadata ? JSON.parse(todo.metadata) : null;
                  const isInvite = todo.type === 'group_invite';
                  const isAccessRequest = todo.type === 'join_request';
                  const isChallengeInvite = todo.type === 'challenge_invite';
                  const isChallengeComplete = todo.type === 'challenge_complete';
                  const isFlaggedContent = todo.type === 'flagged_content';

                  return (
                    <Card key={todo.id} className="p-4" data-testid={`todo-item-${todo.id}`}>
                      <div className="flex items-start justify-between gap-4">
                        <div className="flex-1">
                          <div className="flex items-start gap-2 mb-2">
                            {isInvite && <UserPlus className="w-4 h-4 text-blue-600 mt-1 flex-shrink-0" />}
                            {isAccessRequest && <Users className="w-4 h-4 text-green-600 mt-1 flex-shrink-0" />}
                            {isChallengeInvite && <Gamepad2 className="w-4 h-4 text-orange-600 mt-1 flex-shrink-0" />}
                            {isChallengeComplete && <Trophy className="w-4 h-4 text-yellow-600 mt-1 flex-shrink-0" />}
                            {isFlaggedContent && <Flag className="w-4 h-4 text-red-600 mt-1 flex-shrink-0" />}
                            <div>
                              <p className="text-sm font-medium">{todo.message}</p>
                              {metadata && (
                                <p className="text-xs text-gray-600 mt-1">
                                  Group: {metadata.groupName}
                                </p>
                              )}
                            </div>
                          </div>
                        </div>
                        <div className="flex gap-2 flex-shrink-0">
                          {isInvite && (
                            <Button
                              size="sm"
                              onClick={() => handleAcceptInvite(todo)}
                              disabled={acceptInviteMutation.isPending}
                              data-testid={`button-accept-invite-${todo.id}`}
                            >
                              <Check className="w-4 h-4 mr-1" />
                              Accept
                            </Button>
                          )}
                          {isAccessRequest && (
                            <Button
                              size="sm"
                              onClick={() => handleApproveRequest(todo)}
                              disabled={approveAccessRequestMutation.isPending}
                              data-testid={`button-approve-request-${todo.id}`}
                            >
                              <Check className="w-4 h-4 mr-1" />
                              Approve
                            </Button>
                          )}
                          {isChallengeInvite && (
                            <Button
                              size="sm"
                              onClick={() => {
                                completeTodoMutation.mutate(todo.id);
                                setTodoModalOpen(false);
                                // Navigate to H2H page with challenge ID if available
                                const challengeId = todo.challengeId || todo.groupId;
                                setLocation(challengeId ? `/head-to-head?challengeId=${challengeId}` : '/head-to-head');
                              }}
                              data-testid={`button-view-challenge-${todo.id}`}
                            >
                              <Gamepad2 className="w-4 h-4 mr-1" />
                              View
                            </Button>
                          )}
                          {isChallengeComplete && (
                            <Button
                              size="sm"
                              onClick={() => {
                                completeTodoMutation.mutate(todo.id);
                                setTodoModalOpen(false);
                                // Navigate to H2H results page with completed tab
                                setLocation('/head-to-head?tab=completed');
                              }}
                              data-testid={`button-view-results-${todo.id}`}
                            >
                              <Trophy className="w-4 h-4 mr-1" />
                              View Results
                            </Button>
                          )}
                          {isFlaggedContent && metadata?.word && (
                            <Button
                              size="sm"
                              onClick={() => {
                                completeTodoMutation.mutate(todo.id);
                                setTodoModalOpen(false);
                                // Navigate to admin page with the word in the search query
                                setLocation(`/admin?search=${encodeURIComponent(metadata.word)}`);
                              }}
                              data-testid={`button-edit-word-${todo.id}`}
                            >
                              <Edit className="w-4 h-4 mr-1" />
                              Edit Word
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => handleDecline(todo.id)}
                            disabled={completeTodoMutation.isPending}
                            data-testid={`button-decline-${todo.id}`}
                          >
                            <X className="w-4 h-4 mr-1" />
                            {isInvite || isAccessRequest || isChallengeInvite ? 'Decline' : 'Dismiss'}
                          </Button>
                        </div>
                      </div>
                    </Card>
                  );
                })
              )}
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>

      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Settings</DialogTitle>
            <DialogDescription>
              Customize your game experience
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-6 mt-6">
            <div className="space-y-3">
              <Label htmlFor="voice-select">Voice</Label>
              <Select value={selectedVoice || undefined} onValueChange={handleVoiceChange}>
                <SelectTrigger id="voice-select" data-testid="select-voice">
                  <SelectValue placeholder={availableVoices.length === 0 ? "No voices available" : "Select a voice"} />
                </SelectTrigger>
                <SelectContent>
                  {availableVoices.length === 0 ? (
                    <SelectItem value="none" disabled data-testid="voice-option-none">
                      No voices available
                    </SelectItem>
                  ) : (
                    availableVoices.map((voice) => (
                      <SelectItem key={voice.name} value={voice.name} data-testid={`voice-option-${voice.name}`}>
                        {voice.name}
                      </SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
              {selectedVoice && (
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={() => speakWord("Test")}
                  data-testid="button-test-voice"
                >
                  <Volume2 className="w-4 h-4 mr-2" />
                  Test Voice
                </Button>
              )}
            </div>
            
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="space-y-1">
                  <Label htmlFor="word-hints">Word Length Hints</Label>
                  <p className="text-sm text-muted-foreground">
                    Show blank spaces for each letter
                  </p>
                </div>
                <Switch
                  id="word-hints"
                  checked={showWordHints}
                  onCheckedChange={setShowWordHints}
                  data-testid="switch-word-hints"
                />
              </div>
            </div>

            <div className="space-y-3 pt-4 border-t">
              <div className="flex items-center gap-2">
                <Palette className="w-4 h-4" />
                <Label>Visual Theme</Label>
              </div>
              <Select 
                value={currentTheme} 
                onValueChange={(value) => setTheme(value as typeof currentTheme)}
                disabled={isThemeLoading}
              >
                <SelectTrigger data-testid="select-theme">
                  <SelectValue placeholder="Select a theme" />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(allThemes).map(([themeId, themeInfo]) => {
                    const isUnlocked = unlockedThemes.includes(themeId as typeof currentTheme);
                    return (
                      <SelectItem 
                        key={themeId} 
                        value={themeId} 
                        disabled={!isUnlocked}
                        data-testid={`theme-option-${themeId}`}
                      >
                        <span className="flex items-center gap-2">
                          {themeInfo.name}
                          {!isUnlocked && <Lock className="h-3 w-3 text-muted-foreground" />}
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
              
              <div className="space-y-2">
                <p className="text-sm font-medium">Theme Preview</p>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground text-center">Mascot</p>
                    <div className="flex justify-center bg-muted/30 rounded-md p-2">
                      <img 
                        src={themeAssets.mascotTrophy} 
                        alt="Theme mascot" 
                        className="w-12 h-12 object-contain"
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground text-center">Background</p>
                    <div className="flex justify-center bg-muted/30 rounded-md p-2">
                      <img 
                        src={themeAssets.backgroundLandscape} 
                        alt="Theme background" 
                        className="w-16 h-12 object-cover rounded"
                      />
                    </div>
                  </div>
                </div>
              </div>

              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setSettingsOpen(false);
                  setLocation("/star-shop");
                }}
                className="w-full"
                data-testid="button-go-to-star-shop"
              >
                <ShoppingCart className="w-4 h-4 mr-2" />
                {unlockedThemes.length === 1 
                  ? "Get More Themes in Star Shop" 
                  : "Visit Star Shop"}
              </Button>
            </div>

            <div className="space-y-2 pt-4 border-t">
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4" />
                <span className="text-sm font-medium">Legal</span>
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <a href="/legal/privacy-policy" target="_blank" rel="noopener noreferrer"
                  className="underline underline-offset-2 hover:text-foreground transition-colors"
                  data-testid="link-settings-menu-privacy-policy">
                  Privacy Policy
                </a>
                <span aria-hidden="true">&middot;</span>
                <a href="/legal/terms" target="_blank" rel="noopener noreferrer"
                  className="underline underline-offset-2 hover:text-foreground transition-colors"
                  data-testid="link-settings-menu-terms">
                  Terms of Service
                </a>
                <span aria-hidden="true">&middot;</span>
                <a href="/legal/coppa-parent-notice" target="_blank" rel="noopener noreferrer"
                  className="underline underline-offset-2 hover:text-foreground transition-colors"
                  data-testid="link-settings-menu-coppa-parent-notice">
                  Parent Notice
                </a>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={helpOpen} onOpenChange={setHelpOpen}>
        <DialogContent className="max-w-2xl max-h-[85vh]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <HelpCircle className="w-5 h-5" />
              Help & Support
            </DialogTitle>
            <DialogDescription>
              Learn about game features or send us a message
            </DialogDescription>
          </DialogHeader>
          <ScrollArea className="max-h-[60vh] pr-4">
            <div className="space-y-6 mt-4">
              <Accordion type="single" collapsible className="w-full">
                {user?.role !== "teacher" && (
                  <>
                    <AccordionItem value="game-modes">
                      <AccordionTrigger className="text-left">
                        <div className="flex items-center gap-2">
                          <Gamepad2 className="w-4 h-4 text-primary" />
                          Game Modes
                        </div>
                      </AccordionTrigger>
                      <AccordionContent className="space-y-3 text-sm">
                        <div>
                          <strong>Practice Mode</strong>
                          <p className="text-muted-foreground">Listen to a word and type the correct spelling. See how you did after each word.</p>
                        </div>
                        <div>
                          <strong>Timed Challenge</strong>
                          <p className="text-muted-foreground">Race against the clock! Spell as many words correctly as you can before time runs out.</p>
                        </div>
                        <div>
                          <strong>Quiz Mode</strong>
                          <p className="text-muted-foreground">Similar to Practice mode but you have to wait until all words are complete before seeing your results.</p>
                        </div>
                        <div>
                          <strong>Word Scramble</strong>
                          <p className="text-muted-foreground">Unscramble the jumbled letters to spell the word correctly. Drag and drop or tap letters to move them into place.</p>
                        </div>
                        <div>
                          <strong>Find the Mistake</strong>
                          <p className="text-muted-foreground">Identify the misspelled word among the options. Watch out for tricky spelling errors!</p>
                        </div>
                        <div>
                          <strong>Crossword Puzzle</strong>
                          <p className="text-muted-foreground">Listen to word pronunciations and fill in the crossword grid. A fun twist on spelling practice!</p>
                        </div>
                      </AccordionContent>
                    </AccordionItem>

                    <AccordionItem value="achievements">
                      <AccordionTrigger className="text-left">
                        <div className="flex items-center gap-2">
                          <Trophy className="w-4 h-4 text-yellow-500" />
                          Achievements
                        </div>
                      </AccordionTrigger>
                      <AccordionContent className="space-y-3 text-sm">
                        <p className="text-muted-foreground">
                          Earn achievements as you play! Complete challenges like building streaks, 
                          spelling words correctly on your first try, and mastering different game modes.
                        </p>
                        <div>
                          <strong>How to earn achievements:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li>Build spelling streaks by getting words correct in a row</li>
                            <li>Complete games with high accuracy</li>
                            <li>Try all different game modes</li>
                            <li>Practice consistently over time</li>
                          </ul>
                        </div>
                      </AccordionContent>
                    </AccordionItem>

                    <AccordionItem value="star-shop">
                      <AccordionTrigger className="text-left">
                        <div className="flex items-center gap-2">
                          <ShoppingCart className="w-4 h-4 text-amber-500" />
                          Star Shop
                        </div>
                      </AccordionTrigger>
                      <AccordionContent className="space-y-3 text-sm">
                        <p className="text-muted-foreground">
                          Spend the stars you earn from achievements in the Star Shop!
                        </p>
                        <div>
                          <strong>Earning stars:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li>Complete any game mode with 100% accuracy to earn a star</li>
                            <li>Each word list can earn you one star per game mode</li>
                            <li>Track your earned stars in the Achievements page</li>
                          </ul>
                        </div>
                        <div>
                          <strong>Power-ups:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li><strong>Do Over (1 star):</strong> Retry one incorrect word during a game</li>
                            <li><strong>2nd Chance (5 stars):</strong> Retry all incorrect words at the end of a game</li>
                          </ul>
                        </div>
                        <div>
                          <strong>Themes:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li>Purchase colorful background themes to customize your experience</li>
                            <li>Themes range from 3 to 10 stars each</li>
                            <li>Apply purchased themes from the Star Shop</li>
                          </ul>
                        </div>
                      </AccordionContent>
                    </AccordionItem>

                    <AccordionItem value="head-to-head">
                      <AccordionTrigger className="text-left">
                        <div className="flex items-center gap-2">
                          <Gamepad2 className="w-4 h-4 text-orange-500" />
                          Head to Head Challenge
                        </div>
                      </AccordionTrigger>
                      <AccordionContent className="space-y-3 text-sm">
                        <p className="text-muted-foreground">
                          Challenge your friends to a spelling showdown! Compete on the same word list and see who spells best.
                        </p>
                        <div>
                          <strong>How to start a challenge:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li>Click "H2H Challenge" on the home screen</li>
                            <li>Select a word list to use</li>
                            <li>Search for a friend by username</li>
                            <li>Send your challenge!</li>
                          </ul>
                        </div>
                        <div>
                          <strong>Scoring:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li><strong>+10 points</strong> for each correct word</li>
                            <li><strong>-5 points</strong> for each incorrect word</li>
                            <li><strong>-1 point</strong> for each second elapsed</li>
                            <li>The winner earns a spendable star that counts toward your "Stars Earned" total</li>
                            <li>Note: H2H wins do not count toward word list mastery achievements</li>
                          </ul>
                        </div>
                        <div>
                          <strong>Important notes:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li>Power-ups (Do Over, 2nd Chance) are not allowed</li>
                            <li>Speed matters - finish quickly for a higher score!</li>
                            <li>View your challenge history in "View H2H Games"</li>
                          </ul>
                        </div>
                      </AccordionContent>
                    </AccordionItem>

                    <AccordionItem value="word-lists">
                      <AccordionTrigger className="text-left">
                        <div className="flex items-center gap-2">
                          <List className="w-4 h-4 text-blue-500" />
                          Word Lists
                        </div>
                      </AccordionTrigger>
                      <AccordionContent className="space-y-3 text-sm">
                        <p className="text-muted-foreground">
                          Create custom word lists to practice the words you want to learn!
                        </p>
                        <div>
                          <strong>Creating lists:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li>Go to "My Word Lists" from the main menu</li>
                            <li>Click "Create New List" and add your words</li>
                            <li>You can import words from text files, CSV, or PDF</li>
                            <li>Enable cartoon images to make learning more fun</li>
                          </ul>
                        </div>
                        <div>
                          <strong>Sharing lists:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li>Make lists public for everyone to use</li>
                            <li>Share with specific groups you create</li>
                            <li>Keep lists private for personal practice</li>
                          </ul>
                        </div>
                      </AccordionContent>
                    </AccordionItem>

                    <AccordionItem value="user-groups">
                      <AccordionTrigger className="text-left">
                        <div className="flex items-center gap-2">
                          <Users className="w-4 h-4 text-purple-500" />
                          User Groups
                        </div>
                      </AccordionTrigger>
                      <AccordionContent className="space-y-3 text-sm">
                        <p className="text-muted-foreground">
                          Create or join groups to share word lists with friends, classmates, or family!
                        </p>
                        <div>
                          <strong>Creating a group:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li>Go to "My Groups" from the main menu</li>
                            <li>Click "Create Group" and give it a name</li>
                            <li>Set a password if you want members to join with a code</li>
                            <li>Invite members by username or let them request access</li>
                          </ul>
                        </div>
                        <div>
                          <strong>Joining a group:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li>Accept an invitation from the notifications bell</li>
                            <li>Request to join a group and wait for approval</li>
                            <li>Enter a group password if you have one</li>
                          </ul>
                        </div>
                        <div>
                          <strong>Sharing with groups:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li>When creating a word list, choose "Groups" visibility</li>
                            <li>Select which groups can access your list</li>
                            <li>Group members can then practice with your shared lists</li>
                          </ul>
                        </div>
                      </AccordionContent>
                    </AccordionItem>

                    <AccordionItem value="stats">
                      <AccordionTrigger className="text-left">
                        <div className="flex items-center gap-2">
                          <BookOpen className="w-4 h-4 text-green-500" />
                          My Stats
                        </div>
                      </AccordionTrigger>
                      <AccordionContent className="space-y-3 text-sm">
                        <p className="text-muted-foreground">
                          Track your progress over time with detailed statistics!
                        </p>
                        <div>
                          <strong>Available stats:</strong>
                          <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                            <li>Total games played and words practiced</li>
                            <li>Overall accuracy percentage</li>
                            <li>Best streaks and favorite game modes</li>
                            <li>Most misspelled words to practice</li>
                            <li>Filter by date range to see recent progress</li>
                          </ul>
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  </>
                )}

                <AccordionItem value="for-teachers">
                  <AccordionTrigger className="text-left">
                    <div className="flex items-center gap-2">
                      <UserCircle className="w-4 h-4 text-orange-500" />
                      For Teachers
                    </div>
                  </AccordionTrigger>
                  <AccordionContent className="space-y-3 text-sm">
                    <p className="text-muted-foreground">
                      As a teacher, you can create word lists and groups for your students to practice!
                    </p>
                    <div>
                      <strong>Step 1: Create a User Group</strong>
                      <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                        <li>Go to "User Groups" from the main menu</li>
                        <li>Click "Create Group" and name it after your class</li>
                        <li>Set a password so only your students can join</li>
                        <li>You can also add co-owners (other teachers) to help manage the group</li>
                      </ul>
                    </div>
                    <div>
                      <strong>Step 2: Invite Students</strong>
                      <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                        <li>Share the group password with your students</li>
                        <li>Students join by going to User Groups and entering the password</li>
                        <li>You can also invite students by searching their username</li>
                        <li>Manage members from the "Manage Members" button on your group</li>
                      </ul>
                    </div>
                    <div>
                      <strong>Step 3: Create Word Lists</strong>
                      <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                        <li>Go to "Word Lists" and click "Create New List"</li>
                        <li>Add your spelling words (one per line)</li>
                        <li>Set visibility to "Groups" and select your class group</li>
                        <li>Enable cartoon images to make learning more engaging</li>
                        <li>You can add co-owners to allow other teachers to edit the list</li>
                      </ul>
                    </div>
                    <div>
                      <strong>Monitor Progress</strong>
                      <ul className="list-disc list-inside text-muted-foreground mt-1 space-y-1">
                        <li>Use the Teacher Dashboard to see student performance</li>
                        <li>View accuracy and progress for each word list</li>
                        <li>Identify which words students are struggling with</li>
                      </ul>
                    </div>
                  </AccordionContent>
                </AccordionItem>

                <AccordionItem value="account-types">
                  <AccordionTrigger className="text-left">
                    <div className="flex items-center gap-2">
                      <Info className="w-4 h-4 text-blue-500" />
                      Account Types
                    </div>
                  </AccordionTrigger>
                  <AccordionContent className="space-y-3 text-sm">
                    <p className="text-muted-foreground">
                      Compare features available across different account types. See what's included with Play for Free, Family, and School accounts.
                    </p>
                    <Button 
                      variant="outline" 
                      className="w-full"
                      onClick={() => {
                        setHelpOpen(false);
                        setFeatureComparisonOpen(true);
                      }}
                      data-testid="button-view-account-types"
                    >
                      <Info className="w-4 h-4 mr-2 text-blue-500" />
                      View Account Types & Features
                    </Button>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>

              <div className="border-t pt-6">
                <h3 className="font-semibold flex items-center gap-2 mb-4">
                  <Mail className="w-4 h-4" />
                  Contact Us
                </h3>
                <form 
                  className="space-y-4"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (!contactName || !contactEmail || !contactMessage) {
                      toast({
                        title: "Missing Information",
                        description: "Please fill in all fields",
                        variant: "destructive",
                      });
                      return;
                    }
                    if (contactMessage.length < 10) {
                      toast({
                        title: "Message Too Short",
                        description: "Please write at least 10 characters",
                        variant: "destructive",
                      });
                      return;
                    }
                    setSendingMessage(true);
                    try {
                      const response = await fetch("/api/contact", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                          name: contactName,
                          email: contactEmail,
                          message: contactMessage,
                        }),
                      });
                      if (!response.ok) {
                        throw new Error("Failed to send message");
                      }
                      toast({
                        title: "Message Sent!",
                        description: "Thank you for your feedback. We'll get back to you soon.",
                      });
                      setContactName("");
                      setContactEmail("");
                      setContactMessage("");
                      setHelpOpen(false);
                    } catch (error) {
                      toast({
                        title: "Error",
                        description: "Failed to send message. Please try again.",
                        variant: "destructive",
                      });
                    } finally {
                      setSendingMessage(false);
                    }
                  }}
                >
                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label htmlFor="contact-name">Your Name</Label>
                      <Input
                        id="contact-name"
                        placeholder="Enter your name"
                        value={contactName}
                        onChange={(e) => setContactName(e.target.value)}
                        data-testid="input-contact-name"
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="contact-email">Email</Label>
                      <Input
                        id="contact-email"
                        type="email"
                        placeholder="your@email.com"
                        value={contactEmail}
                        onChange={(e) => setContactEmail(e.target.value)}
                        data-testid="input-contact-email"
                      />
                    </div>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="contact-message">Message</Label>
                    <Textarea
                      id="contact-message"
                      placeholder="How can we help? Share your questions, feedback, or suggestions..."
                      value={contactMessage}
                      onChange={(e) => setContactMessage(e.target.value)}
                      className="min-h-[100px]"
                      data-testid="input-contact-message"
                    />
                  </div>
                  <Button 
                    type="submit" 
                    className="w-full"
                    disabled={sendingMessage}
                    data-testid="button-send-message"
                  >
                    <Send className="w-4 h-4 mr-2" />
                    {sendingMessage ? "Sending..." : "Send Message"}
                  </Button>
                </form>
              </div>

              <div className="border-t pt-4 mt-6 text-center">
                <p className="text-xs text-muted-foreground">
                  Version {appVersion?.version || APP_VERSION}
                </p>
              </div>
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>

      <Dialog open={profileOpen} onOpenChange={setProfileOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UserCircle className="w-5 h-5" />
              Edit Profile
            </DialogTitle>
            <DialogDescription>
              Update your profile information
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 mt-4">
            {user?.accountType === 'family_child' ? (
              <div className="space-y-2">
                <Label htmlFor="profile-first-name">First Name</Label>
                <Input
                  id="profile-first-name"
                  type="text"
                  value={profileFirstName}
                  readOnly
                  disabled
                  placeholder="First name"
                  data-testid="input-profile-firstname"
                />
                <p className="text-xs text-muted-foreground">To change your child's name, update it from the Family Dashboard.</p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="profile-first-name">First Name</Label>
                    <Input
                      id="profile-first-name"
                      type="text"
                      value={profileFirstName}
                      onChange={(e) => setProfileFirstName(e.target.value)}
                      placeholder="First name"
                      data-testid="input-profile-firstname"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="profile-last-name">Last Name</Label>
                    <Input
                      id="profile-last-name"
                      type="text"
                      value={profileLastName}
                      onChange={(e) => setProfileLastName(e.target.value)}
                      placeholder="Last name"
                      data-testid="input-profile-lastname"
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="profile-email">Email</Label>
                  <Input
                    id="profile-email"
                    type="email"
                    value={profileEmail}
                    onChange={(e) => setProfileEmail(e.target.value)}
                    placeholder="your.email@example.com"
                    data-testid="input-profile-email"
                  />
                  <p className="text-sm text-gray-500">Used for password reset requests</p>
                </div>
              </>
            )}
            <div className="space-y-2">
              <Label>Choose Your Avatar</Label>
              <div className="grid grid-cols-6 gap-2">
                {avatarOptions.map((avatar) => (
                  <button
                    key={avatar.emoji}
                    type="button"
                    onClick={() => {
                      setProfileAvatar(avatar.emoji);
                      setProfileAvatarFile(null);
                      setProfileAvatarPreview(null);
                    }}
                    className={`
                      aspect-square rounded-lg text-3xl flex items-center justify-center
                      transition-all hover-elevate active-elevate-2
                      ${profileAvatar === avatar.emoji
                        ? "bg-purple-100 border-2 border-purple-600"
                        : "bg-white border border-gray-200"
                      }
                    `}
                    data-testid={`button-profile-avatar-${avatar.label.toLowerCase()}`}
                    aria-label={avatar.label}
                  >
                    {avatar.emoji}
                  </button>
                ))}
              </div>
              <div className="pt-2">
                <Label htmlFor="profile-avatar-upload" className="cursor-pointer">
                  <div 
                    className={`
                      border-2 border-dashed rounded-lg p-4 flex items-center justify-center gap-3 transition-all hover-elevate active-elevate-2
                      ${profileAvatar === "custom"
                        ? "border-purple-600 bg-purple-50"
                        : "border-gray-300 bg-white"
                      }
                    `}
                  >
                    {profileAvatarPreview ? (
                      <>
                        <img 
                          src={profileAvatarPreview} 
                          alt="Custom avatar preview" 
                          className="w-12 h-12 rounded-full object-cover"
                        />
                        <span className="text-sm font-medium">Custom Avatar Selected</span>
                      </>
                    ) : user?.selectedAvatar?.startsWith('/objects/') ? (
                      <>
                        <img 
                          src={assetUrl(user.selectedAvatar)} 
                          alt="Current avatar" 
                          className="w-12 h-12 rounded-full object-cover"
                        />
                        <span className="text-sm font-medium">Upload New Avatar</span>
                      </>
                    ) : (
                      <>
                        <UserCircle className="w-6 h-6 text-gray-400" />
                        <span className="text-sm font-medium">Upload Custom Avatar</span>
                      </>
                    )}
                  </div>
                  <Input
                    id="profile-avatar-upload"
                    type="file"
                    accept="image/*"
                    onChange={handleProfileAvatarFileChange}
                    className="hidden"
                    data-testid="input-profile-custom-avatar"
                  />
                </Label>
                <p className="text-sm text-gray-500 mt-1">Max 5MB, JPG/PNG/GIF</p>
              </div>
            </div>
            <Button
              onClick={handleSaveProfile}
              className="w-full"
              disabled={updateProfileMutation.isPending}
              data-testid="button-save-profile"
            >
              {updateProfileMutation.isPending ? "Saving..." : "Save Changes"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <FeatureComparisonDialog 
        open={featureComparisonOpen} 
        onOpenChange={setFeatureComparisonOpen} 
      />

      <Dialog open={myAccountOpen} onOpenChange={setMyAccountOpen}>
        <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CreditCard className="w-5 h-5" />
              My Account
            </DialogTitle>
            <DialogDescription>
              View your account details and payment history
            </DialogDescription>
          </DialogHeader>
          
          {isLoadingAccount ? (
            <div className="flex items-center justify-center py-8">
              <div className="animate-spin w-6 h-6 border-2 border-primary border-t-transparent rounded-full" />
            </div>
          ) : accountInfo ? (
            <div className="space-y-6">
              <div className="space-y-4">
                <div className="flex items-center justify-between py-2 border-b">
                  <span className="text-muted-foreground">Account Type</span>
                  <Badge variant="secondary">
                    {accountInfo.accountType === 'family_parent' ? 'Family (Parent)' :
                     accountInfo.accountType === 'family_child' ? 'Family (Child)' :
                     accountInfo.accountType === 'school' ? 'School' :
                     accountInfo.accountType}
                  </Badge>
                </div>
                
                <div className="flex items-center justify-between py-2 border-b">
                  <span className="text-muted-foreground flex items-center gap-2">
                    <Calendar className="w-4 h-4" />
                    Account Created
                  </span>
                  <span className="font-medium">
                    {accountInfo.createdAt ? new Date(accountInfo.createdAt).toLocaleDateString() : 'N/A'}
                  </span>
                </div>
                
                {(accountInfo.accountType === 'family_parent' || accountInfo.accountType === 'family_child') && (
                  <>
                    <div className="flex items-center justify-between py-2 border-b">
                      <span className="text-muted-foreground flex items-center gap-2">
                        <Calendar className="w-4 h-4" />
                        Subscription Expires
                      </span>
                      <span className="font-medium">
                        {accountInfo.subscriptionExpiresAt 
                          ? new Date(accountInfo.subscriptionExpiresAt).toLocaleDateString()
                          : 'N/A'}
                      </span>
                    </div>
                    
                    <div className="flex items-center justify-between py-2 border-b">
                      <span className="text-muted-foreground flex items-center gap-2">
                        <CreditCard className="w-4 h-4" />
                        Payment Method
                      </span>
                      <span className="font-medium">
                        {formatPaymentMethod(accountInfo.lastPaymentMethod)}
                      </span>
                    </div>
                    
                    <div className="flex items-center justify-between py-2 border-b">
                      <span className="text-muted-foreground flex items-center gap-2">
                        <DollarSign className="w-4 h-4" />
                        Subscription Amount
                      </span>
                      <span className="font-medium">
                        {(() => {
                          const latest = accountInfo.paymentHistory[0];
                          const isNativeIap = accountInfo.lastPaymentMethod === "apple_iap"
                            || accountInfo.lastPaymentMethod === "google_play";
                          const amt = isNativeIap
                            ? accountInfo.subscriptionAmount ?? latest?.amount
                            : latest?.amount ?? accountInfo.subscriptionAmount;
                          if (amt == null) return "—";
                          if (amt === 0) return "Free (promo)";
                          if (amt === 199) return "$1.99 / month";
                          if (amt === 1999) return "$19.99 / year";
                          return `$${(amt / 100).toFixed(2)}`;
                        })()}
                      </span>
                    </div>
                  </>
                )}
              </div>
              
              {!onNative && accountInfo.isParent && accountInfo.accountType === 'family_parent' && accountInfo.vpcStatus === 'verified' && (
                <div className="pt-2 border-t">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 text-sm">
                      <RefreshCw className="w-4 h-4 text-muted-foreground" />
                      <span className="font-medium">Auto-renewal</span>
                      <span className="text-xs text-muted-foreground">
                        {accountInfo.autoRenew ? "— renews automatically" : "— will not renew"}
                      </span>
                    </div>
                    <Switch
                      checked={accountInfo.autoRenew}
                      onCheckedChange={(checked) => autoRenewMutation.mutate(checked)}
                      disabled={autoRenewMutation.isPending}
                      data-testid="switch-auto-renew"
                    />
                  </div>
                </div>
              )}

              {accountInfo.paymentHistory.length > 0 && (
                <div className="space-y-3">
                  <h4 className="font-semibold flex items-center gap-2">
                    <DollarSign className="w-4 h-4" />
                    Payment History
                  </h4>
                  <div className="space-y-2">
                    {accountInfo.paymentHistory.map((payment) => (
                      <div key={payment.id} className="flex items-center justify-between p-3 bg-muted rounded-lg">
                        <div>
                          <p className="font-medium">${(payment.amount / 100).toFixed(2)}</p>
                          <p className="text-sm text-muted-foreground">
                            {payment.description || 'Subscription payment'}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {new Date(payment.paymentDate).toLocaleDateString()}
                          </p>
                        </div>
                        <div className="flex flex-col items-end gap-1">
                          <Badge variant={payment.status === 'completed' ? 'default' : 'secondary'}>
                            {payment.status}
                          </Badge>
                          <span className="text-xs text-muted-foreground">
                            {formatPaymentMethod(payment.paymentMethod)}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              
              {accountInfo.paymentHistory.length === 0 && (accountInfo.accountType === 'family_parent' || accountInfo.accountType === 'family_child') && (
                <div className="text-center py-4 text-muted-foreground">
                  <p>No payment history available</p>
                </div>
              )}
              
              {accountInfo.isParent && accountInfo.accountType === 'family_parent' && (() => {
                const isVerified = accountInfo.vpcStatus === 'verified';
                const isActive = isVerified && accountInfo.subscriptionExpiresAt && new Date(accountInfo.subscriptionExpiresAt) > new Date();
                const isPending = !isVerified;
                return (
                  <div className="pt-4 border-t space-y-3">
                    <p className="text-sm font-medium">
                      {isPending ? "Activate Your Subscription" : isActive ? "Renew Subscription Early" : "Subscription Expired — Renew"}
                    </p>
                    {onNative ? (
                      isActive ? (
                        <div className="space-y-2">
                          <p className="text-xs text-muted-foreground">
                            Your subscription renews automatically through the App Store. You can change or cancel it anytime in your device's Settings.
                          </p>
                          <Button className="w-full" variant="outline" onClick={openAppStoreSubscriptions} data-testid="button-manage-subscription-appstore">
                            <RefreshCw className="w-4 h-4 mr-2" /> Manage Subscription
                          </Button>
                          <Button className="w-full" variant="ghost" onClick={handleIapRestore} disabled={iap.restoring} data-testid="button-restore-purchases">
                            {iap.restoring ? "Restoring…" : "Restore previous purchase"}
                          </Button>
                        </div>
                      ) : (
                        <div className="space-y-3">
                          <div className="flex gap-2">
                            <Button variant={renewPlanType === "monthly" ? "default" : "outline"} size="sm" className="flex-1" onClick={() => setRenewPlanType("monthly")} data-testid="button-plan-monthly-native">
                              $1.99 / month
                            </Button>
                            <Button variant={renewPlanType === "yearly" ? "default" : "outline"} size="sm" className="flex-1" onClick={() => setRenewPlanType("yearly")} data-testid="button-plan-yearly-native">
                              $19.99 / year
                            </Button>
                          </div>
                          <Button className="w-full" onClick={handleIapPurchase} disabled={iap.purchasing} data-testid="button-subscribe-appstore">
                            {iap.purchasing ? (
                              <>
                                <div className="animate-spin w-4 h-4 border-2 border-white border-t-transparent rounded-full mr-2" />
                                Processing…
                              </>
                            ) : (
                              <>
                                <CreditCard className="w-4 h-4 mr-2" />
                                Subscribe via App Store
                              </>
                            )}
                          </Button>
                          <Button className="w-full" variant="ghost" onClick={handleIapRestore} disabled={iap.restoring} data-testid="button-restore-purchases">
                            {iap.restoring ? "Restoring…" : "Restore previous purchase"}
                          </Button>
                        </div>
                      )
                    ) : (
                    <>
                    {/* Plan selection buttons */}
                    {(() => {
                      const monthlyApplies = renewPromoValid && (renewPromoValid.applicablePlans === "both" || renewPromoValid.applicablePlans === "monthly");
                      const yearlyApplies = renewPromoValid && (renewPromoValid.applicablePlans === "both" || renewPromoValid.applicablePlans === "annual");
                      return (
                        <div className="flex gap-2">
                          <Button
                            variant={renewPlanType === "monthly" ? "default" : "outline"}
                            size="sm"
                            className="flex-1"
                            onClick={() => setRenewPlanType("monthly")}
                            data-testid="button-plan-monthly"
                          >
                            {monthlyApplies ? (
                              <span className="flex flex-col items-center leading-tight">
                                <span className="line-through text-xs opacity-70">$1.99</span>
                                <span>${(1.99 * (1 - renewPromoValid!.discountPercent / 100)).toFixed(2)} / mo</span>
                              </span>
                            ) : "$1.99 / month"}
                          </Button>
                          <Button
                            variant={renewPlanType === "yearly" ? "default" : "outline"}
                            size="sm"
                            className="flex-1"
                            onClick={() => setRenewPlanType("yearly")}
                            data-testid="button-plan-yearly"
                          >
                            {yearlyApplies ? (
                              <span className="flex flex-col items-center leading-tight">
                                <span className="line-through text-xs opacity-70">$19.99</span>
                                <span>${(19.99 * (1 - renewPromoValid!.discountPercent / 100)).toFixed(2)} / yr</span>
                              </span>
                            ) : "$19.99 / year"}
                          </Button>
                        </div>
                      );
                    })()}
                    {/* Promo code input */}
                    <div className="space-y-1">
                      <div className="flex gap-2">
                        <input
                          type="text"
                          placeholder="Promo code (optional)"
                          value={renewPromoCode}
                          onChange={e => {
                            setRenewPromoCode(e.target.value.toUpperCase());
                            setRenewPromoValid(null);
                            setRenewPromoError(null);
                          }}
                          onKeyDown={e => { if (e.key === "Enter") validateRenewPromo(); }}
                          disabled={!!renewPromoValid}
                          className="flex-1 h-9 rounded-md border border-input bg-background px-3 text-sm font-mono tracking-wider focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
                          data-testid="input-renew-promo-code"
                        />
                        {renewPromoValid ? (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => { setRenewPromoValid(null); setRenewPromoCode(""); setRenewPromoError(null); }}
                            data-testid="button-renew-promo-clear"
                          >
                            Remove
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={validateRenewPromo}
                            disabled={!renewPromoCode.trim() || renewPromoValidating}
                            data-testid="button-renew-promo-apply"
                          >
                            {renewPromoValidating ? <div className="animate-spin w-3 h-3 border-2 border-current border-t-transparent rounded-full" /> : "Apply"}
                          </Button>
                        )}
                      </div>
                      {renewPromoValid && (
                        <p className="text-xs text-green-600 dark:text-green-400 font-medium">
                          {renewPromoValid.discountPercent}% off applied
                          {renewPromoValid.applicablePlans !== "both" && ` (${renewPromoValid.applicablePlans} plan only)`}
                          {renewPromoValid.duration === "forever" ? " — permanent discount" : " — first period only"}
                        </p>
                      )}
                      {renewPromoError && (
                        <p className="text-xs text-destructive">{renewPromoError}</p>
                      )}
                    </div>
                    <Button
                      onClick={() => startSubscriptionMutation.mutate(renewPlanType)}
                      disabled={startSubscriptionMutation.isPending}
                      className="w-full"
                      data-testid="button-subscribe-stripe"
                    >
                      {startSubscriptionMutation.isPending ? (
                        <>
                          <div className="animate-spin w-4 h-4 border-2 border-white border-t-transparent rounded-full mr-2" />
                          Redirecting…
                        </>
                      ) : (
                        <>
                          <CreditCard className="w-4 h-4 mr-2" />
                          {isPending ? "Complete Subscription" : isActive ? "Renew Early via Stripe" : "Renew via Stripe"}
                        </>
                      )}
                    </Button>
                    <p className="text-xs text-muted-foreground text-center">
                      You'll be taken to Stripe's secure checkout page.
                    </p>
                    </>
                    )}
                  </div>
                );
              })()}

              {user && !isGuestMode && (
                <div className="pt-4 border-t">
                  <h4 className="font-semibold text-destructive mb-1">Delete Account</h4>
                  <p className="text-sm text-muted-foreground mb-3">
                    {accountInfo.isParent && accountInfo.accountType === 'family_parent'
                      ? "Permanently delete your account and your entire family, including all child accounts and their data. This cannot be undone."
                      : "Permanently delete your account and all of your data, including your progress. This cannot be undone."}
                  </p>
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button variant="destructive" className="w-full" data-testid="button-delete-account">
                        Delete My Account
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Delete your account?</AlertDialogTitle>
                        <AlertDialogDescription>
                          {accountInfo.isParent && accountInfo.accountType === 'family_parent'
                            ? "This permanently deletes your account and every child account in your family, along with all progress and data. This action cannot be undone."
                            : "This permanently deletes your account and all of your data, including your progress. This action cannot be undone."}
                          {onNative ? " If you have an App Store subscription, remember to also cancel it in your device's Settings." : ""}
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel data-testid="button-cancel-delete-account">Cancel</AlertDialogCancel>
                        <AlertDialogAction
                          onClick={() => deleteAccountMutation.mutate()}
                          className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                          data-testid="button-confirm-delete-account"
                        >
                          Delete Account
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </div>
              )}
            </div>
          ) : (
            <div className="text-center py-8 text-muted-foreground">
              <p>Unable to load account information</p>
            </div>
          )}
        </DialogContent>
      </Dialog>

    </>
  );
}
