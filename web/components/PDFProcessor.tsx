'use client';

import React, { useState, useEffect } from 'react';
import { FileUpload, FileList, FileWithPreview } from './FileUpload';
import {
  Download,
  CheckCircle,
  AlertCircle,
  Loader2,
  FileDown,
  FileCode,
  FileType,
  Sparkles,
  Image as ImageIcon,
} from 'lucide-react';
import { getDemoHeaders, addUploadToSession } from '../utils/session';

interface ProcessingResult {
  documentId: string;
  status: 'completed' | 'failed';
  previewUrl?: string;
  htmlUrl?: string;
  textUrl?: string;
  csvUrl?: string;
  analysisUrl?: string;
  error?: string;
}

export default function PDFProcessor() {
  const [selectedFiles, setSelectedFiles] = useState<FileWithPreview[]>([]);
  const [uploadProgress, setUploadProgress] = useState<{
    [key: string]: number;
  }>({});
  const [uploadStatus, setUploadStatus] = useState<{
    [key: string]: 'pending' | 'uploading' | 'success' | 'error';
  }>({});
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingStatus, setProcessingStatus] = useState<string>('');
  const [processingStep, setProcessingStep] = useState<number>(0);
  const [result, setResult] = useState<ProcessingResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [processingSteps, setProcessingSteps] = useState<
    Array<{
      step: number;
      title: string;
      description: string;
      estimated_duration?: string;
    }>
  >([
    // Default steps in case the API is unavailable. They match what the worker
    // does today (services/api/app/processing_steps.py).
    {
      step: 0,
      title: 'Document Upload',
      description: 'Securely uploading your PDF document...',
    },
    {
      step: 1,
      title: 'File Validation',
      description: 'Checking the file type and size...',
    },
    {
      step: 2,
      title: 'Text Extraction',
      description: 'Extracting text and tables from each page...',
    },
    {
      step: 3,
      title: 'Image Detection',
      description: 'Finding images on each page...',
    },
    {
      step: 4,
      title: 'HTML Export',
      description: 'Building HTML from the extracted content...',
    },
    {
      step: 5,
      title: 'Text Export',
      description: 'Writing plain text in reading order...',
    },
    {
      step: 6,
      title: 'CSV Export',
      description: 'Writing extracted lines and metadata to CSV...',
    },
    {
      step: 7,
      title: 'Preview',
      description: 'Rendering the first page...',
    },
    {
      step: 8,
      title: 'Extraction Report',
      description: 'Recording what was extracted...',
    },
    {
      step: 9,
      title: 'Saving Exports',
      description: 'Saving your exports...',
    },
    {
      step: 10,
      title: 'Exports Ready',
      description:
        'Your exports are ready. An accessible PDF is not produced yet.',
    },
  ]);

  // Load processing steps from API
  useEffect(() => {
    const loadProcessingSteps = async () => {
      try {
        const response = await fetch(
          'http://localhost:8000/demo/processing-steps'
        );
        if (response.ok) {
          const data = await response.json();
          if (data.steps && Array.isArray(data.steps)) {
            setProcessingSteps(data.steps);
          }
        }
      } catch (error) {
        console.warn(
          'Failed to load processing steps from API, using defaults:',
          error
        );
        // Keep the default fallback steps
      }
    };

    loadProcessingSteps();
  }, []);

  const handleFilesSelected = (files: FileWithPreview[]) => {
    setSelectedFiles(files);
    setResult(null);
    setError(null);
    // Initialize upload status for new files
    files.forEach((file) => {
      setUploadStatus((prev) => ({ ...prev, [file.id]: 'pending' }));
    });
  };

  const handleRemoveFile = (fileId: string) => {
    setSelectedFiles((prev) => prev.filter((f) => f.id !== fileId));
    setUploadProgress((prev) => {
      const newProgress = { ...prev };
      delete newProgress[fileId];
      return newProgress;
    });
    setUploadStatus((prev) => {
      const newStatus = { ...prev };
      delete newStatus[fileId];
      return newStatus;
    });
  };

  const processFiles = async () => {
    if (selectedFiles.length === 0) return;

    const file = selectedFiles[0]; // Process first file
    setIsProcessing(true);
    setError(null);
    setResult(null);

    try {
      // Start with step 0
      setProcessingStep(0);
      setUploadStatus((prev) => ({ ...prev, [file.id]: 'uploading' }));
      setProcessingStatus(processingSteps[0].description);

      // Simulate upload progress with step progression
      for (let i = 0; i <= 100; i += 10) {
        setUploadProgress((prev) => ({ ...prev, [file.id]: i }));
        if (i === 50) {
          setProcessingStep(1);
          setProcessingStatus(processingSteps[1].description);
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }

      // First get presigned URL for upload (using demo endpoint)
      const presignedResponse = await fetch(
        'http://localhost:8000/documents/demo/upload',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...getDemoHeaders(),
          },
          body: JSON.stringify({
            filename: file.name,
            content_type: 'application/pdf',
            file_size: file.size,
          }),
        }
      );

      if (!presignedResponse.ok) {
        const errorText = await presignedResponse.text();
        console.error('Presigned URL error:', errorText);

        let errorMessage = 'Failed to get upload URL';

        try {
          const errorData = JSON.parse(errorText);
          if (presignedResponse.status === 429) {
            // Rate limit error
            const message =
              errorData.message ||
              errorData.detail ||
              'Upload limit reached. Please try again later.';
            errorMessage = `⏰ ${message}`;
          } else if (errorData.message) {
            errorMessage = errorData.message;
          } else if (errorData.detail) {
            errorMessage = errorData.detail;
          }
        } catch {
          // If JSON parsing fails, use status-specific messages
          if (presignedResponse.status === 429) {
            errorMessage = '⏰ Upload limit reached. Please try again later.';
          } else if (presignedResponse.status >= 500) {
            errorMessage =
              '🔧 Server error. Please try again in a few moments.';
          } else if (presignedResponse.status === 403) {
            errorMessage = '🚫 Access denied. Please check your permissions.';
          }
        }

        throw new Error(errorMessage);
      }

      const presignedData = await presignedResponse.json();
      const { upload_url, fields, doc_id, s3_key } = presignedData;

      // Upload file to S3 using FormData for presigned POST
      const formData = new FormData();
      // Add all fields from the presigned response
      if (fields) {
        Object.entries(fields).forEach(([key, value]) => {
          formData.append(key, value as string);
        });
      }
      // File must be added last
      formData.append('file', file);

      const uploadResponse = await fetch(upload_url, {
        method: 'POST',
        body: formData,
      });

      if (!uploadResponse.ok) {
        const errorText = await uploadResponse.text();
        console.error('Upload error:', errorText);
        throw new Error('Upload failed');
      }

      // Create document record
      const createResponse = await fetch(
        'http://localhost:8000/documents/demo/create',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...getDemoHeaders(),
          },
          body: JSON.stringify({
            doc_id,
            s3_key,
            filename: file.name,
            content_type: 'application/pdf',
            file_size: file.size,
          }),
        }
      );

      // Save to session storage
      addUploadToSession(doc_id, file.name);

      if (!createResponse.ok) {
        const errorText = await createResponse.text();
        console.error('Create document error:', errorText);
        throw new Error('Failed to create document');
      }

      // Extract document ID from the presigned response
      const documentId = doc_id;

      setUploadStatus((prev) => ({ ...prev, [file.id]: 'success' }));
      setProcessingStep(2);
      setProcessingStatus(processingSteps[2].description);

      // Poll for processing status with step progression
      let attempts = 0;
      const maxAttempts = 120; // 10 minutes max

      while (attempts < maxAttempts) {
        // Progress through the AI processing steps
        const stepIndex = Math.min(
          2 + Math.floor((attempts / maxAttempts) * 8),
          9
        );
        if (stepIndex !== processingStep && stepIndex < 10) {
          setProcessingStep(stepIndex);
          setProcessingStatus(processingSteps[stepIndex].description);
        }

        await new Promise((resolve) => setTimeout(resolve, 5000)); // Poll every 5 seconds

        const statusResponse = await fetch(
          `http://localhost:8000/documents/demo/${documentId}`,
          {
            headers: getDemoHeaders(),
          }
        );
        if (!statusResponse.ok) {
          console.error(`Status check failed for ${documentId}`);
          // Continue polling instead of throwing
          attempts++;
          continue;
        }

        const statusData = await statusResponse.json();

        // Check if document is stuck in pending for too long (development mode feedback)
        if (statusData.status === 'pending' && attempts > 30) {
          // After 2.5 minutes
          setProcessingStatus(
            '⚠️ Document is taking longer than expected. The processing pipeline may need to be started.'
          );
        }

        if (statusData.status === 'completed') {
          // Final step - completion
          setProcessingStep(10);
          setProcessingStatus(processingSteps[10].description);
          // Get download URLs for the exports the worker produced. There is no
          // accessible PDF until a tagging engine is configured.
          const urls: Record<string, string> = {};
          const formats = ['preview', 'html', 'text', 'csv', 'analysis'];

          for (const format of formats) {
            try {
              const response = await fetch(
                `http://localhost:8000/documents/demo/${documentId}/downloads?document_type=${format}`,
                { headers: getDemoHeaders() }
              );
              if (response.ok) {
                const data = await response.json();
                urls[format] = data.download_url;
              }
            } catch (err) {
              console.error(`Failed to get ${format} URL:`, err);
            }
          }

          // Set result with all available URLs
          const processedResult = {
            documentId,
            status: 'completed' as const,
            previewUrl: urls.preview || '#',
            htmlUrl: urls.html || '#',
            textUrl: urls.text || '#',
            csvUrl: urls.csv || '#',
            analysisUrl: urls.analysis || '#',
          };

          // Store result in sessionStorage for retrieval after sign-in
          sessionStorage.setItem(
            `result_${documentId}`,
            JSON.stringify(processedResult)
          );

          setResult(processedResult);
          setProcessingStatus('Exports ready');
          break;
        } else if (statusData.status === 'failed') {
          throw new Error(statusData.error || 'Processing failed');
        }

        attempts++;
      }

      if (attempts >= maxAttempts) {
        throw new Error(
          'Processing timeout - The document was uploaded successfully but the processing pipeline may not be fully operational in this development environment. The document is saved and can be processed when the full pipeline is running.'
        );
      }
    } catch (err) {
      console.error('Processing error:', err);
      setError(
        err instanceof Error
          ? err.message
          : 'An error occurred during processing'
      );
      setUploadStatus((prev) => ({ ...prev, [file.id]: 'error' }));
      setResult(null);
    } finally {
      setIsProcessing(false);
      setProcessingStatus('');
    }
  };

  const resetProcessor = () => {
    setSelectedFiles([]);
    setUploadProgress({});
    setUploadStatus({});
    setProcessingStep(0);
    setProcessingStatus('');
    setResult(null);
    setError(null);
  };

  return (
    <div className="w-full max-w-5xl mx-auto">
      {/* Hero Upload Section */}
      {!result && (
        <div className="bg-white rounded-2xl shadow-xl p-8 border border-gray-100">
          <div className="text-center mb-8">
            <div className="inline-flex items-center justify-center w-16 h-16 bg-blue-100 rounded-full mb-4">
              <Sparkles className="w-8 h-8 text-blue-600" />
            </div>
            <h2 className="text-3xl font-bold text-gray-900 mb-2">
              Try It Now - Free!
            </h2>
            <p className="text-lg text-gray-600">
              Upload your PDF and watch AI make it accessible in seconds
            </p>
          </div>

          {/* File Upload Area */}
          <FileUpload
            onFilesSelected={handleFilesSelected}
            maxFiles={1}
            accept={{ 'application/pdf': ['.pdf'] }}
            disabled={isProcessing}
            className="mb-6"
          />

          {/* Selected Files List */}
          {selectedFiles.length > 0 && (
            <>
              <FileList
                files={selectedFiles}
                onRemoveFile={handleRemoveFile}
                uploadProgress={uploadProgress}
                uploadStatus={uploadStatus}
                disabled={isProcessing}
              />

              {/* Process Button */}
              {!isProcessing && (
                <button
                  onClick={processFiles}
                  className="w-full mt-6 py-4 px-6 bg-linear-to-r/srgb from-blue-600 to-blue-700 text-white rounded-lg hover:from-blue-700 hover:to-blue-800 transition-all duration-200 font-semibold text-lg shadow-lg hover:shadow-xl transform hover:-translate-y-0.5"
                >
                  <Sparkles className="inline-block w-5 h-5 mr-2" />
                  Process with AI
                </button>
              )}
            </>
          )}

          {/* Processing Status with Ticker */}
          {isProcessing && (
            <div className="mt-6">
              {/* Current Step Display */}
              <div className="text-center mb-6">
                <Loader2 className="w-8 h-8 text-blue-600 animate-spin mx-auto mb-3" />
                <h3 className="text-xl font-semibold text-gray-900 mb-2">
                  {processingSteps[processingStep]?.title}
                </h3>
                <p className="text-gray-600">{processingStatus}</p>
              </div>

              {/* Progress Steps Ticker */}
              <div className="bg-gray-50 rounded-xl p-6">
                <div className="flex items-center justify-between mb-4">
                  <h4 className="font-medium text-gray-900">
                    Processing Steps
                  </h4>
                  <span className="text-sm text-gray-500">
                    Step {processingStep + 1} of {processingSteps.length}
                  </span>
                </div>

                {/* Progress Bar */}
                <div className="w-full bg-gray-200 rounded-full h-2 mb-4">
                  <div
                    className="bg-blue-600 h-2 rounded-full transition-all duration-500"
                    style={{
                      width: `${((processingStep + 1) / processingSteps.length) * 100}%`,
                    }}
                  />
                </div>

                {/* Steps List */}
                <div className="space-y-2 max-h-32 overflow-y-auto">
                  {processingSteps.map((step, index) => (
                    <div
                      key={step.step}
                      className={`flex items-center text-sm ${
                        index === processingStep
                          ? 'text-blue-600 font-medium'
                          : index < processingStep
                            ? 'text-green-600'
                            : 'text-gray-400'
                      }`}
                    >
                      <div
                        className={`w-4 h-4 rounded-full mr-3 shrink-0 ${
                          index === processingStep
                            ? 'bg-blue-600 animate-pulse'
                            : index < processingStep
                              ? 'bg-green-600'
                              : 'bg-gray-300'
                        }`}
                      >
                        {index < processingStep && (
                          <CheckCircle className="w-4 h-4 text-white" />
                        )}
                        {index === processingStep && (
                          <div className="w-2 h-2 bg-white rounded-full mx-auto mt-1" />
                        )}
                      </div>
                      <span>{step.title}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Error Message */}
          {error && (
            <div className="mt-6 bg-red-50 border border-red-200 rounded-lg p-4">
              <div className="flex items-start">
                <AlertCircle className="w-5 h-5 text-red-600 mt-0.5 mr-3 shrink-0" />
                <div>
                  <h3 className="font-semibold text-red-900">
                    Processing Error
                  </h3>
                  <p className="text-sm text-red-700 mt-1">{error}</p>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Results Section */}
      {result && result.status === 'completed' && (
        <div className="space-y-6">
          {/* Success Banner */}
          <div className="bg-linear-to-r/srgb from-green-50 to-emerald-50 border border-green-200 rounded-2xl p-6 shadow-lg">
            <div className="flex items-center">
              <div className="shrink-0">
                <CheckCircle className="w-12 h-12 text-green-600" />
              </div>
              <div className="ml-4">
                <h3 className="text-2xl font-bold text-green-900">
                  Your exports are ready
                </h3>
                <p className="text-green-700 mt-1">
                  We extracted your PDF&apos;s text into HTML, plain text and
                  CSV. An accessible (tagged) PDF is not available yet: no
                  tagging engine is configured, so nothing has been checked
                  against WCAG or PDF/UA.
                </p>
              </div>
            </div>
          </div>

          {/* Preview Section */}
          {result.previewUrl && result.previewUrl !== '#' && (
            <div className="bg-white rounded-2xl shadow-xl p-8 border border-gray-100">
              <h3 className="text-xl font-bold text-gray-900 mb-6 flex items-center">
                <ImageIcon className="w-6 h-6 mr-2 text-purple-600" />
                Document Preview
              </h3>
              <div className="bg-gray-50 rounded-xl p-4 flex justify-center">
                <img
                  src={result.previewUrl}
                  alt="PDF Preview"
                  className="max-w-full h-auto rounded-lg shadow-lg"
                  style={{ maxHeight: '600px' }}
                />
              </div>
            </div>
          )}

          {/* Download Section */}
          <div className="bg-white rounded-2xl shadow-xl p-8 border border-gray-100">
            <h3 className="text-xl font-bold text-gray-900 mb-6 flex items-center">
              <Download className="w-6 h-6 mr-2 text-blue-600" />
              Download Your Exports
            </h3>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {/* Accessible PDF: not produced until a tagging engine runs */}
              <div className="relative p-6 bg-linear-to-br/srgb from-gray-50 to-gray-100 rounded-xl border-2 border-dashed border-gray-300">
                <FileDown className="w-8 h-8 text-gray-400 mb-3" />
                <h4 className="font-semibold text-gray-700">Accessible PDF</h4>
                <p className="text-sm text-gray-600 mt-1">Not available yet</p>
              </div>

              {/* HTML Version - Free */}
              <a
                href={result.htmlUrl}
                download
                className="group relative p-6 bg-linear-to-br/srgb from-purple-50 to-purple-100 rounded-xl hover:shadow-lg transition-all duration-200 hover:-translate-y-1"
              >
                <div className="absolute top-2 right-2">
                  <span className="text-xs bg-green-100 text-green-700 px-2 py-1 rounded-full">
                    Free
                  </span>
                </div>
                <FileCode className="w-8 h-8 text-purple-600 mb-3" />
                <h4 className="font-semibold text-purple-900">HTML Version</h4>
                <p className="text-sm text-purple-700 mt-1">Web-ready format</p>
              </a>

              {/* Plain Text - Free */}
              <a
                href={result.textUrl}
                download
                className="group relative p-6 bg-linear-to-br/srgb from-green-50 to-green-100 rounded-xl hover:shadow-lg transition-all duration-200 hover:-translate-y-1"
              >
                <div className="absolute top-2 right-2">
                  <span className="text-xs bg-green-100 text-green-700 px-2 py-1 rounded-full">
                    Free
                  </span>
                </div>
                <FileType className="w-8 h-8 text-green-600 mb-3" />
                <h4 className="font-semibold text-green-900">Plain Text</h4>
                <p className="text-sm text-green-700 mt-1">Simple format</p>
              </a>
            </div>
          </div>

          {/* Extraction report */}
          {result.analysisUrl && result.analysisUrl !== '#' && (
            <div className="bg-white rounded-2xl shadow-xl p-8 border border-gray-100">
              <h3 className="text-xl font-bold text-gray-900 mb-2">
                Extraction report
              </h3>
              <p className="text-sm text-gray-600 mb-4">
                What was extracted from your PDF: pages, text, tables and
                images. It has no accessibility score, because no validator has
                run.
              </p>
              <a
                href={result.analysisUrl}
                download
                className="inline-flex items-center px-4 py-2 text-blue-700 border border-blue-200 rounded-lg hover:bg-blue-50"
              >
                <Download className="w-4 h-4 mr-2" />
                Download report (JSON)
              </a>
            </div>
          )}

          {/* Try Another Button */}
          <div className="text-center">
            <button
              onClick={resetProcessor}
              className="inline-flex items-center px-8 py-3 bg-white border-2 border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50 transition-colors font-medium"
            >
              <Sparkles className="w-5 h-5 mr-2" />
              Process Another PDF
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
