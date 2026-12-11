from qdrant_client import QdrantClient

client = QdrantClient(host="localhost", port=6333) # Atau pakai URL cloud-mu

def search_two_collections(query_embedding, match_count=5):
    # Tentukan nama 2 collection kamu di sini
    collections = ["knowledge_chunks", "knowledge_documents"]
    
    all_results = []
    
    for col_name in collections:
        try:
            results = client.search(
                collection_name=col_name,
                query_vector=query_embedding,
                limit=match_count
            )
            # Tambahkan hasil dari collection ini ke list gabungan
            all_results.extend(results)
        except Exception as e:
            print(f"Gagal search di collection {col_name}: {e}")
            
    # (Opsional) Urutkan ulang berdasarkan skor tertinggi jika dibutuhkan
    all_results.sort(key=lambda x: x.score, reverse=True)
    
    # Ambil teratas sejumlah match_count
    return all_results[:match_count]