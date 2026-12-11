// Inisialisasi Kredensial - Hardcoded for Security
const APPWRITE_ENDPOINT   = 'https://sgp.cloud.appwrite.io/v1';
const APPWRITE_PROJECT    = '69d9eeb20034b5287618';
const APPWRITE_DATABASE   = '69d9f15c0001694b8ef4';
const APPWRITE_COLLECTION = 'invoice';
const APPWRITE_LOG_COLLECTION = '6aa8f9550018ae5de429'; // Koleksi riwayat aktivitas

const client = new Appwrite.Client()
    .setEndpoint(APPWRITE_ENDPOINT)
    .setProject(APPWRITE_PROJECT);

const databases = new Appwrite.Databases(client);
const account = new Appwrite.Account(client);


const API = {
    checkContext() {
        if (!APPWRITE_DATABASE || !APPWRITE_COLLECTION || !APPWRITE_ENDPOINT || !APPWRITE_PROJECT) {
            throw new Error("Konfigurasi Appwrite belum lengkap. Silakan isi di menu Pengaturan.");
        }
    },
    
    async getSession() {
        this.checkContext();
        try {
            return await account.get();
        } catch (error) {
            return null; // Not logged in
        }
    },

    async login(email, password) {
        this.checkContext();
        try {
            // Create session
            const session = await account.createEmailPasswordSession(email, password);
            return session;
        } catch (error) {
            console.error("Login failed:", error);
            throw error;
        }
    },

    async logout() {
        this.checkContext();
        try {
            await account.deleteSession('current');
        } catch (error) {
            console.error("Logout failed:", error);
            throw error;
        }
    },
    
    async getInvoices(limit = 10, offset = 0, searchQuery = "", typeFilter = "all", sortBy = "$createdAt", sortDir = "desc") {
        this.checkContext();
        try {
            const queries = [
                Appwrite.Query.limit(limit),
                Appwrite.Query.offset(offset)
            ];

            if (sortDir === "desc") {
                queries.push(Appwrite.Query.orderDesc(sortBy));
            } else {
                queries.push(Appwrite.Query.orderAsc(sortBy));
            }

            if (searchQuery) {
                // Split query into individual terms for fuzzy matching
                const terms = searchQuery.trim().split(/\s+/);
                // For each term, add an OR that searches both NoInvoice and clientName
                terms.forEach(term => {
                    queries.push(Appwrite.Query.or([
                        Appwrite.Query.search('NoInvoice', term),
                        Appwrite.Query.search('clientName', term)
                    ]));
                });
            }

            // Filter tipe: Sewa prefix 'SW', Reguler prefix 'INV'
            if (typeFilter === 'rental') {
                queries.push(Appwrite.Query.startsWith('NoInvoice', 'SW'));
            } else if (typeFilter === 'normal') {
                // Reguler menggunakan prefix 'INV' (sesuai generateInvNumber)
                queries.push(Appwrite.Query.startsWith('NoInvoice', 'INV'));
            }

            const response = await databases.listDocuments(APPWRITE_DATABASE, APPWRITE_COLLECTION, queries);
            return {
                documents: response.documents,
                total: response.total
            };
        } catch (error) {
            console.error("Error fetching invoices:", error);
            throw error;
        }
    },

    async getInvoicesStats() {
        this.checkContext();
        try {
            let allDocs = [];
            let lastId = null;
            const limit = 100;

            while (true) {
                const queries = [
                    Appwrite.Query.orderDesc('$createdAt'),
                    Appwrite.Query.limit(limit)
                ];
                if (lastId) {
                    queries.push(Appwrite.Query.cursorAfter(lastId));
                }

                const response = await databases.listDocuments(APPWRITE_DATABASE, APPWRITE_COLLECTION, queries);
                const docs = response.documents || [];
                allDocs = allDocs.concat(docs);

                if (docs.length < limit) {
                    break;
                }
                lastId = docs[docs.length - 1].$id;
            }

            return allDocs;
        } catch (error) {
            console.error("Error fetching stats:", error);
            throw error;
        }
    },

    async createInvoice(data) {
        this.checkContext();
        try {
            const response = await databases.createDocument(
                APPWRITE_DATABASE, 
                APPWRITE_COLLECTION, 
                Appwrite.ID.unique(), 
                data
            );
            return response;
        } catch (error) {
            console.error("Error creating invoice:", error);
            throw error;
        }
    },

    async getInvoice(id) {
        this.checkContext();
        try {
            const response = await databases.getDocument(APPWRITE_DATABASE, APPWRITE_COLLECTION, id);
            return response;
        } catch (error) {
            console.error("Error fetching invoice:", error);
            return null;
        }
    },

    async deleteInvoice(id) {
        this.checkContext();
        try {
            await databases.deleteDocument(APPWRITE_DATABASE, APPWRITE_COLLECTION, id);
        } catch (error) {
            console.error("Error deleting invoice:", error);
            throw error;
        }
    },

    async updateInvoice(id, data) {
        this.checkContext();
        try {
            const response = await databases.updateDocument(
                APPWRITE_DATABASE,
                APPWRITE_COLLECTION,
                id,
                data
            );
            return response;
        } catch (error) {
            console.error("Error updating invoice:", error);
            throw error;
        }
    },

    async updateInvoiceStatus(id, newStatus) {
        this.checkContext();
        try {
            const response = await databases.updateDocument(
                APPWRITE_DATABASE,
                APPWRITE_COLLECTION,
                id,
                { paymentStatus: newStatus }
            );
            return response;
        } catch (error) {
            console.error("Error updating status:", error);
            throw error;
        }
    },

    // ── Activity Log ─────────────────────────────────────

    async addLog(data) {
        try {
            return await databases.createDocument(
                APPWRITE_DATABASE,
                APPWRITE_LOG_COLLECTION,
                Appwrite.ID.unique(),
                data
            );
        } catch (error) {
            console.error("Error saving activity log:", error);
        }
    },

    async getLogs(limit = 200) {
        try {
            const response = await databases.listDocuments(
                APPWRITE_DATABASE,
                APPWRITE_LOG_COLLECTION,
                [
                    Appwrite.Query.orderDesc('ts'),
                    Appwrite.Query.limit(limit)
                ]
            );
            return response.documents;
        } catch (error) {
            console.error("Error fetching logs:", error);
            return [];
        }
    },

    async clearLogs() {
        try {
            // Fetch all log IDs then delete them
            let offset = 0;
            while (true) {
                const res = await databases.listDocuments(
                    APPWRITE_DATABASE,
                    APPWRITE_LOG_COLLECTION,
                    [Appwrite.Query.limit(100), Appwrite.Query.offset(offset)]
                );
                if (res.documents.length === 0) break;
                await Promise.all(res.documents.map(doc =>
                    databases.deleteDocument(APPWRITE_DATABASE, APPWRITE_LOG_COLLECTION, doc.$id)
                ));
                if (res.documents.length < 100) break;
                offset += 100;
            }
        } catch (error) {
            console.error("Error clearing logs:", error);
        }
    }
};
