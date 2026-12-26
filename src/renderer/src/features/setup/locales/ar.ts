import type { SetupTranslations } from './en'

export const ar = {
  common: {
    title: 'إعداد Aura POS',
    progress: 'تقدّم الإعداد',
    step: 'الخطوة {current} من {total}',
    completed: 'مكتملة',
    current: 'الخطوة الحالية',
    language: 'اللغة',
    arabic: 'العربية',
    english: 'English',
    lightMode: 'تفعيل الوضع الفاتح',
    darkMode: 'تفعيل الوضع الداكن',
    optional: 'اختياري',
    required: 'مطلوب',
    back: 'السابق',
    next: 'التالي',
    start: 'بدء الإعداد',
    submit: 'إنشاء الحساب وإكمال الإعداد',
    saving: 'جارٍ حفظ الإعدادات…',
    retry: 'إعادة المحاولة',
    login: 'الانتقال إلى تسجيل الدخول'
  },
  steps: {
    welcome: 'الترحيب',
    welcomeDescription: 'اختر اللغة',
    store: 'بيانات المتجر',
    storeDescription: 'أدخل بيانات المتجر واختر العملة',
    admin: 'حساب المدير',
    adminDescription: 'أنشئ بيانات تسجيل الدخول',
    complete: 'اكتمال الإعداد',
    completeDescription: 'سجّل الدخول لبدء استخدام Aura POS'
  },
  welcome: {
    title: 'مرحبًا بك في Aura POS',
    description: 'أدخل بيانات متجرك وأنشئ حساب المدير على هذا الجهاز.',
    chooseLanguage: 'اختر لغتك المفضلة',
    languageHint: 'يمكنك تغيير اللغة لاحقًا من الإعدادات.'
  },
  store: {
    title: 'أدخل بيانات متجرك',
    description: 'ستظهر هذه البيانات على الفواتير المطبوعة.',
    nameHint: 'أدخل اسم المتجر بالعربية أو الإنجليزية أو باللغتين.',
    storeNameAr: 'اسم المتجر بالعربية',
    storeNameEn: 'اسم المتجر بالإنجليزية',
    storeNameArPlaceholder: 'مثال للمستلزمات',
    storeNameEnPlaceholder: 'Example Accessories',
    phone: 'رقم الهاتف',
    phonePlaceholder: 'أدخل الرقم مع مفتاح المدينة أو الدولة',
    address: 'عنوان المتجر',
    addressPlaceholder: 'الشارع، الحي، المدينة',
    taxNumber: 'رقم التسجيل الضريبي',
    taxNumberPlaceholder: 'أدخل رقم التسجيل',
    currency: 'عملة المتجر',
    currencyPlaceholder: 'اختر العملة',
    currencyHint: 'تأكّد من اختيار العملة الصحيحة قبل تسجيل أول عملية بيع.'
  },
  currencies: {
    EGP: 'جنيه مصري',
    SAR: 'ريال سعودي',
    AED: 'درهم إماراتي',
    USD: 'دولار أمريكي',
    EUR: 'يورو',
    GBP: 'جنيه إسترليني'
  },
  admin: {
    title: 'أنشئ حساب المدير',
    description: 'استخدم هذا الحساب لتسجيل الدخول وإدارة متجرك.',
    displayName: 'الاسم الكامل',
    displayNamePlaceholder: 'أدخل اسمك الكامل',
    username: 'اسم المستخدم',
    usernamePlaceholder: 'اختر اسم المستخدم',
    password: 'كلمة المرور',
    passwordPlaceholder: 'أدخل كلمة المرور',
    confirmPassword: 'تأكيد كلمة المرور',
    confirmPasswordPlaceholder: 'أعد إدخال كلمة المرور نفسها',
    passwordHint: 'استخدم 15 حرفًا على الأقل. يمكنك اختيار عبارة من عدة كلمات ليسهل تذكّرها.',
    showPassword: 'إظهار كلمة المرور',
    hidePassword: 'إخفاء كلمة المرور',
    showConfirmation: 'إظهار تأكيد كلمة المرور',
    hideConfirmation: 'إخفاء تأكيد كلمة المرور',
    passwordLengthMet: 'اكتمل الحد الأدنى لطول كلمة المرور',
    passwordsMatch: 'كلمتا المرور متطابقتان'
  },
  complete: {
    title: 'متجرك جاهز',
    description: 'تم حفظ إعدادات المتجر وإنشاء حساب المدير.',
    storeName: 'اسم المتجر',
    username: 'اسم المستخدم',
    loginHint: 'سجّل الدخول باستخدام اسم المستخدم وكلمة المرور اللذين اخترتهما.'
  },
  validation: {
    storeNameRequired: 'أدخل اسم المتجر بلغة واحدة على الأقل.',
    storeNameTooLong: 'يجب ألا يتجاوز اسم المتجر 150 حرفًا لكل لغة.',
    phoneTooLong: 'يجب ألا يتجاوز رقم الهاتف 40 حرفًا.',
    addressTooLong: 'يجب ألا يتجاوز العنوان 300 حرف.',
    taxNumberTooLong: 'يجب ألا يتجاوز رقم التسجيل الضريبي 60 حرفًا.',
    currencyRequired: 'اختر عملة مدعومة.',
    displayNameRequired: 'أدخل اسمك الكامل.',
    usernameRequired: 'أدخل اسم المستخدم.',
    accountNameTooLong: 'أدخل 100 حرف كحد أقصى.',
    invalidText: 'احذف فواصل الأسطر والأحرف غير المدعومة.',
    passwordRequired: 'أدخل كلمة مرور لا تتكوّن من مسافات فقط.',
    passwordTooShort: 'استخدم 15 حرفًا على الأقل.',
    passwordTooLong: 'كلمة المرور طويلة جدًا. اختر كلمة مرور أقصر.',
    confirmPasswordRequired: 'أعد إدخال كلمة المرور.',
    passwordMismatch: 'كلمتا المرور غير متطابقتين.'
  },
  errors: {
    FORBIDDEN: 'لا يمكن فتح الإعداد من هذه النافذة. أعد فتح Aura POS.',
    BUSY: 'الإعداد جارٍ بالفعل. يُرجى الانتظار.',
    SETUP_CLOSED: 'لم يعد الإعداد الأولي متاحًا. أعد فتح Aura POS للمتابعة.',
    INVALID_INPUT: 'راجع البيانات التي أدخلتها ثم حاول مرة أخرى.',
    SETUP_FAILED: 'تعذّر إكمال الإعداد. حاول مرة أخرى.'
  },
  startup: {
    loading: 'جارٍ التحقق من حالة الإعداد…',
    unavailable: 'تعذّر الاتصال بالتطبيق. أعد فتح Aura POS.',
    recoveryTitle: 'يلزم استرداد الحساب',
    NO_ACTIVE_USERS: 'لا توجد حسابات نشطة. تواصل مع مدير النظام أو الدعم الفني.',
    ADMIN_ROLE_MISSING: 'دور مدير النظام غير موجود. تواصل مع الدعم الفني.'
  }
} satisfies SetupTranslations
